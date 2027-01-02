import io
import random
from functools import partial

import pytest
from curation_images import LIMITS, add, build
from PIL import Image, ImageDraw
from sample_images import make_image

from activelabel.core.constants import EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.curation.checks.issues import (
    _group_duplicates,
    choose_kept,
    duplicate_groups,
    flag_files,
    flag_issues,
    keep_image,
    keep_reason,
    map_links,
)
from activelabel.curation.checks.quality import hamming, measure_images
from activelabel.curation.summary import suggest_exclusions, summary
from activelabel.images.curation_record import (
    Thresholds,
    duplicate_group_of,
    exact_copies,
    flagged_duplicates,
    load_duplicate_of,
    load_kept_by_hand,
    load_label_conflicts,
)
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task


def test_measure_and_issues(tmp_path):
    manifest = build(tmp_path)
    assert measure_images(manifest) == 7
    assert measure_images(manifest) == 0  # already measured
    assert measure_images(manifest, recompute=True) == 7
    record = manifest.get("ok1")
    assert 0 < record.metrics["brightness"] < 255
    assert len(record.phash) == 16
    assert manifest.get("dark").metrics["brightness"] < manifest.get("ok1").metrics["brightness"]
    assert manifest.get("blur").metrics["sharpness"] < manifest.get("ok1").metrics["sharpness"]

    counts = flag_issues(manifest, LIMITS)
    assert "dark" in manifest.get("dark").issues
    assert "blurry" in manifest.get("blur").issues
    assert "small" in manifest.get("tiny").issues
    assert "odd_aspect" in manifest.get("wide").issues
    assert manifest.get("ok1").issues == []
    assert counts["dark"] == 1 and counts["small"] == 1 and set(counts) >= {"grayscale", "near_duplicate"}


def test_grayscale_flag(tmp_path):
    manifest = Manifest(tmp_path)
    path = add(manifest, "color", seed=1)
    gray = manifest.project_dir / "images" / "gray.png"
    Image.open(path).convert("L").save(gray)
    manifest.add([ImageRecord("gray", "g.png", "images/gray.png", 64, 48, 1, "2026")])
    measure_images(manifest)
    flag_issues(manifest, LIMITS)
    assert "grayscale" in manifest.get("gray").issues
    assert "grayscale" not in manifest.get("color").issues


def test_near_duplicates_keep_the_biggest(tmp_path):
    manifest = Manifest(tmp_path)
    big = add(manifest, "big", size=(128, 96), seed=1)
    small = manifest.project_dir / "images" / "small.png"
    Image.open(big).resize((64, 48)).save(small)
    manifest.add([ImageRecord("small", "s.png", "images/small.png", 64, 48, 1, "2026")])
    add(manifest, "other", size=(128, 96), seed=9)
    measure_images(manifest)
    assert hamming(manifest.get("big").phash, manifest.get("small").phash) <= 6
    flag_issues(manifest, LIMITS)
    assert "near_duplicate" in manifest.get("small").issues
    assert "near_duplicate" not in manifest.get("big").issues
    assert "near_duplicate" not in manifest.get("other").issues
    assert load_duplicate_of(tmp_path) == {"small": "big"}
    assert "small" in suggest_exclusions(manifest)["near_duplicate"]


def shape_on(manifest, name, background):
    """A 64x64 image of one white circle on ``background``, added to the manifest."""
    path = manifest.project_dir / "images" / f"{name}.png"
    path.parent.mkdir(parents=True, exist_ok=True)
    image = Image.new("RGB", (64, 64), background)
    ImageDraw.Draw(image).ellipse((12, 20, 40, 48), fill=(240, 240, 240))
    image.save(path)
    manifest.add([ImageRecord(name, f"{name}.png", f"images/{name}.png", 64, 64, 1, "2026")])


def test_one_shape_on_other_colors_is_not_a_near_duplicate_and_the_same_colors_are(tmp_path):
    manifest = Manifest(tmp_path)
    shape_on(manifest, "red", (200, 30, 30))
    shape_on(manifest, "blue", (30, 60, 200))
    shape_on(manifest, "red2", (204, 33, 28))
    measure_images(manifest)
    assert hamming(manifest.get("red").phash, manifest.get("blue").phash) <= LIMITS.phash_distance
    assert manifest.get("blue").metrics["blue"] > 150
    flag_issues(manifest, LIMITS)
    assert "near_duplicate" not in manifest.get("blue").issues  # the gray hash is the same: the color is not
    assert set(load_duplicate_of(tmp_path)) | set(load_duplicate_of(tmp_path).values()) == {"red", "red2"}


def test_a_near_duplicate_of_another_class_is_not_suggested_to_leave_out(tmp_path):
    manifest = Manifest(tmp_path)
    shape_on(manifest, "a", (200, 30, 30))
    shape_on(manifest, "b", (204, 33, 28))
    shape_on(manifest, "c", (198, 28, 33))
    measure_images(manifest)
    labels = {"a": [Label("red")], "b": [Label("blue")], "c": [Label("red")]}
    save_annotations(tmp_path, AnnotationSet(Task.CLASSIFICATION, ["red", "blue"], labels, {}))
    flag_issues(manifest, LIMITS)
    flagged = {i for i in "abc" if "near_duplicate" in manifest.get(i).issues}
    assert len(flagged) == 1 and "b" not in flagged  # the copy of its own class only
    conflicts = load_label_conflicts(tmp_path)
    assert list(conflicts) == ["b"] and conflicts["b"] in {"a", "c"}  # the label check lists the pair (#3633)


def test_excluded_are_ignored(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    manifest.set_status(["dark"], EXCLUDED, "x")
    counts = flag_issues(manifest, LIMITS)
    assert counts["dark"] == 0 and manifest.get("dark").issues == []
    assert summary(manifest)["totals"] == {"images": 7, "active": 6, "excluded": 1, "measured": 6}


def _find_root(parent, x):
    """The root of ``x`` in the union-find forest ``parent``."""
    while parent[x] != x:
        x = parent[x]
    return x


def test_group_duplicates_matches_a_brute_force_search():
    rng = random.Random(7)
    hashes = [rng.getrandbits(64) for _ in range(150)]
    for k in range(0, 150, 5):  # near copies at distances 0..8 of an earlier hash
        flips = rng.sample(range(64), k % 9)
        hashes[k + 1] = hashes[k] ^ sum(1 << b for b in flips)
    texts = [f"{h:016x}" for h in hashes]
    ids = [f"i{n}" for n in range(len(texts))]
    for limit in (0, 3, 6, 10):
        parent = list(range(len(ids)))
        find = partial(_find_root, parent)
        for a in range(len(ids)):
            for b in range(a + 1, len(ids)):
                if hamming(texts[a], texts[b]) <= limit:
                    parent[find(a)] = find(b)
        expected: dict[int, set[str]] = {}
        for n, i in enumerate(ids):
            expected.setdefault(find(n), set()).add(i)
        want = sorted(sorted(g) for g in expected.values() if len(g) > 1)
        got = sorted(sorted(g) for g in _group_duplicates(ids, texts, limit))
        assert got == want


def test_files_deleted_or_changed_on_disk_are_flagged_and_kept_by_the_thresholds(tmp_path):
    """#620: Curation finds a deleted file and a replaced one (even of the same size); the flags survive a new
    flagging with other thresholds and go away when the file is back."""
    manifest = Manifest(tmp_path / "p")
    sources = [make_image(tmp_path / "src" / f"{n}.png", seed=n) for n in range(4)]
    ingest_files(manifest, [(p.name, io.BytesIO(p.read_bytes())) for p in sources])
    gone, edited, swapped, fine = sorted(manifest.all(), key=lambda r: r.name)
    files = {r.id: manifest.file_path(r) for r in (gone, edited, swapped)}
    backup = {i: p.read_bytes() for i, p in files.items()}
    files[gone.id].unlink()
    files[edited.id].write_bytes(backup[edited.id] + b"x")
    same_size = bytearray(backup[swapped.id])
    same_size[-20] ^= 0xFF  # one byte flipped: same size, other content
    files[swapped.id].write_bytes(bytes(same_size))
    assert flag_files(manifest) == {"file_missing": 1, "file_changed": 2}
    assert manifest.get(gone.id).issues == ["file_missing"] and manifest.get(fine.id).issues == []
    assert manifest.file_problem(manifest.get(swapped.id)) is None  # the quick check only sees the size
    measure_images(manifest)
    counts = flag_issues(manifest, LIMITS)
    assert counts["file_missing"] == 1 and counts["file_changed"] == 2
    assert "file_changed" in manifest.get(edited.id).issues
    for image_id, data in backup.items():
        files[image_id].write_bytes(data)
    assert flag_files(manifest) == {"file_missing": 0, "file_changed": 0}
    assert all("file_" not in " ".join(r.issues) for r in manifest.all())


def test_the_similarity_map_adds_near_duplicates_the_hash_misses(tmp_path):
    manifest = Manifest(tmp_path)
    add(manifest, "big", size=(128, 96), seed=1)
    add(manifest, "crop", size=(120, 90), seed=2)  # another picture for the hash
    add(manifest, "other", size=(128, 96), seed=9)
    measure_images(manifest)
    assert hamming(manifest.get("big").phash, manifest.get("crop").phash) > LIMITS.phash_distance
    SimilarityStore(tmp_path).update(near_pairs=[["big", "crop", 0.01], ["big", "other", 0.08]])
    flag_issues(manifest, LIMITS)
    assert "near_duplicate" in manifest.get("crop").issues
    assert "near_duplicate" not in manifest.get("other").issues  # farther than embedding_distance
    assert load_duplicate_of(tmp_path) == {"crop": "big"}
    off = Thresholds(min_side=40, low_contrast=3.0, embedding_distance=0)
    flag_issues(manifest, off)
    assert "near_duplicate" not in manifest.get("crop").issues


def test_map_links_reads_the_pairs_within_the_distance(tmp_path):
    assert map_links(tmp_path, 0.05) == []  # no map
    SimilarityStore(tmp_path).update(near_pairs=[["a", "b", 0.01], ["a", "c", 0.06], ["bad"]])
    assert map_links(tmp_path, 0.05) == [("a", "b")]
    assert map_links(tmp_path, 0.1) == [("a", "b"), ("a", "c")]
    assert map_links(tmp_path, 0) == []
    assert map_links(tmp_path, 0.1, above=0.01) == [("a", "c")]


def test_group_duplicates_joins_the_extra_links_of_known_ids():
    hashes = ["0000000000000000", "ffffffffffffffff", "0f0f0f0f0f0f0f0f"]
    groups = _group_duplicates(["a", "b", "c"], hashes, 0, [("a", "b"), ("b", "zzz")])
    assert groups == [["a", "b"]]


def _hashed(image_id, phash, width=64, height=48, **metrics):
    measures = {"brightness": 128.0, "contrast": 50.0, "sharpness": 100.0, **metrics}
    return ImageRecord(
        image_id,
        f"{image_id}.png",
        f"images/{image_id}.png",
        width,
        height,
        1,
        "2026",
        metrics=measures,
        phash=phash,
    )


def test_choose_kept_prefers_the_annotated_image_then_the_one_without_problems():
    big, small = _hashed("big", "0" * 16, 128, 96), _hashed("small", "0" * 16)
    assert choose_kept([big, small], {}, {}) == "big"
    assert choose_kept([big, small], {"small": 2}, {}) == "small"  # the annotated one wins over the area
    assert choose_kept([big, small], {"small": 1, "big": 3}, {}) == "big"  # more objects
    assert choose_kept([big, small], {}, {"big": ["grayscale"]}) == "small"  # fewer problems
    assert choose_kept([big, _hashed("sharp", "0" * 16, 128, 96, sharpness=500.0)], {}, {}) == "sharp"
    assert choose_kept([_hashed("a", "0" * 16), _hashed("b", "0" * 16)], {}, {}) == "b"  # id breaks the tie


def test_the_annotated_original_is_kept_over_a_bigger_grayscale_copy(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add([_hashed("original", "0" * 16), _hashed("copy", "0" * 16, 128, 96, grayscale=1.0)])
    save_annotations(
        tmp_path, AnnotationSet(Task.DETECTION, ["a"], {"original": [Label("a", bbox=[0, 0, 1, 1])]}, {})
    )
    flag_issues(manifest, LIMITS)
    assert "near_duplicate" in manifest.get("copy").issues
    assert "near_duplicate" not in manifest.get("original").issues
    assert load_duplicate_of(tmp_path) == {"copy": "original"}


def test_a_chain_is_grouped_but_only_the_close_ones_are_suggested(tmp_path):
    manifest = Manifest(tmp_path)
    # A~B and B~C within 6 bits, A and C 8 bits apart; A is the biggest, so it is kept
    manifest.add(
        [
            _hashed("a", "0000000000000000", 128, 96),
            _hashed("b", "000000000000000f"),
            _hashed("c", "00000000000000ff"),
        ]
    )
    flag_issues(manifest, LIMITS)
    assert "near_duplicate" in manifest.get("b").issues
    assert "near_duplicate" not in manifest.get("c").issues  # too far from the kept image
    assert "c" not in suggest_exclusions(manifest)["near_duplicate"]
    assert load_duplicate_of(tmp_path) == {
        "b": "a",
        "c": "a",
    }  # the data split still keeps the chain together
    issues = {r.id: r.issues for r in manifest.all()}
    assert flagged_duplicates(load_duplicate_of(tmp_path), issues) == {"b": "a"}  # what FiftyOne shows (#910)


def test_keep_reason_names_the_first_rule_that_decided():
    big, small = _hashed("big", "0" * 16, 128, 96), _hashed("small", "0" * 16)
    assert keep_reason(small, [big], {"small": 1}, {}) == "objects"
    assert keep_reason(small, [big], {}, {"big": ["blurry"]}) == "fewer_problems"
    assert keep_reason(big, [small], {}, {}) == "area"
    sharp, soft = _hashed("sharp", "0" * 16, sharpness=500.0), _hashed("soft", "0" * 16)
    assert keep_reason(sharp, [soft], {}, {}) == "sharpness"
    assert keep_reason(_hashed("b", "0" * 16), [_hashed("a", "0" * 16)], {}, {}) == "id"
    assert (
        keep_reason(big, [small, _hashed("mid", "0" * 16, 96, 64)], {}, {}) == "area"
    )  # the runner-up counts


def _three_copies(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add(
        [
            _hashed("big", "0" * 16, 128, 96),
            _hashed("same", "0" * 16),
            _hashed("near", "000000000000000f"),
            _hashed("alone", "f" * 16),
        ]
    )
    flag_issues(manifest, LIMITS)
    return manifest


def test_duplicate_groups_say_which_image_is_kept_and_why(tmp_path):
    manifest = _three_copies(tmp_path)
    assert duplicate_groups(manifest) == [
        {"kept": "big", "images": ["big", "same", "near"], "reason": "area"}
    ]
    manifest.set_status(["near"], EXCLUDED)
    assert duplicate_groups(manifest)[0]["images"] == ["big", "same"]  # excluded images leave the group
    manifest.set_status(["same"], EXCLUDED)
    assert duplicate_groups(manifest) == []  # a group of one is nothing to decide


def test_duplicate_groups_hold_only_the_copies_the_tile_counts(tmp_path):
    """The far end of a chain is in ``duplicate_of`` for the split, not in the group drawn (#4574)."""
    manifest = Manifest(tmp_path)
    manifest.add(
        [
            _hashed("a", "0000000000000000", 128, 96),
            _hashed("b", "000000000000000f"),
            _hashed("c", "00000000000000ff"),
        ]
    )
    flag_issues(manifest, LIMITS)
    near = {r.id for r in manifest.active() if "near_duplicate" in r.issues}
    assert set(load_duplicate_of(tmp_path)) == {"b", "c"}  # the whole chain stays together in a split
    groups = duplicate_groups(manifest)
    assert [g["images"] for g in groups] == [["a", "b"]]
    assert sum(len(g["images"]) - 1 for g in groups) == len(near)


def test_exact_copies_are_the_near_duplicates_at_distance_zero(tmp_path):
    manifest = _three_copies(tmp_path)
    assert exact_copies(load_duplicate_of(tmp_path), manifest.active()) == {"same"}  # "near" is 4 bits away
    assert exact_copies({}, manifest.active()) == set()


def test_exact_copies_are_never_more_than_the_near_duplicates(tmp_path):
    """Two far ends of a chain with the same hash are not flagged, so they are not exact copies (#1735)."""
    manifest = Manifest(tmp_path)
    manifest.add(
        [
            _hashed("a", "0000000000000000", 128, 96),
            _hashed("b", "000000000000000f"),
            _hashed("c", "00000000000000ff"),
            _hashed("d", "00000000000000ff"),
        ]
    )
    flag_issues(manifest, LIMITS)
    near = {r.id for r in manifest.active() if "near_duplicate" in r.issues}
    exact = exact_copies(load_duplicate_of(tmp_path), manifest.active())
    assert near == {"b"} and exact == set()
    manifest.set_status(sorted(near), EXCLUDED)
    assert exact_copies(load_duplicate_of(tmp_path), manifest.active()) == set()


def test_excluding_the_blurry_images_flags_no_new_ones(tmp_path):
    """The median sharpness counts the excluded images too, so it does not move after an exclusion (#1735)."""
    manifest = Manifest(tmp_path)
    sharpness = [5.0, 20.0, 30.0, 40.0, 100.0, 100.0, 100.0, 100.0]
    manifest.add([_hashed(f"i{n}", f"{n:016x}", sharpness=s) for n, s in enumerate(sharpness)])
    limits = Thresholds(phash_distance=0, blur_floor=1.0, blur_relative=0.5, blur_ceiling=150.0)
    flag_issues(manifest, limits)
    blurry = sorted(r.id for r in manifest.active() if "blurry" in r.issues)
    assert blurry == ["i0", "i1", "i2"]  # below half the median (70)
    manifest.set_status(blurry, EXCLUDED)
    counts = flag_issues(manifest, limits)
    assert counts["blurry"] == 0


def test_keeping_another_image_survives_a_new_analysis(tmp_path):
    manifest = _three_copies(tmp_path)
    assert duplicate_group_of(load_duplicate_of(tmp_path), "near") == {"big", "same", "near"}
    assert duplicate_group_of(load_duplicate_of(tmp_path), "alone") == set()
    keep_image(tmp_path, "near")
    flag_issues(manifest, LIMITS)
    assert load_duplicate_of(tmp_path) == {"big": "near", "same": "near"}
    assert "near_duplicate" not in manifest.get("near").issues
    assert {"near_duplicate"} <= set(manifest.get("big").issues)
    assert duplicate_groups(manifest)[0]["reason"] == "manual"
    flag_issues(manifest, LIMITS)  # a later analysis keeps the choice
    assert load_duplicate_of(tmp_path) == {"big": "near", "same": "near"}
    keep_image(tmp_path, "same")  # a new choice in the same group replaces the old one
    assert load_kept_by_hand(tmp_path) == ["same"]
    flag_issues(manifest, LIMITS)
    assert duplicate_groups(manifest)[0]["kept"] == "same"


def test_keeping_an_image_of_no_group_is_refused(tmp_path):
    manifest = _three_copies(tmp_path)
    with pytest.raises(CodedError) as caught:
        keep_image(tmp_path, "alone")
    assert (caught.value.code, caught.value.params) == ("not_in_duplicate_group", {"image": "alone"})
    assert load_kept_by_hand(manifest.project_dir) == []
