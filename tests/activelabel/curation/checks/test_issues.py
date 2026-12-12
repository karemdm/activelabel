import io
import random

import pytest
from curation_images import LIMITS, add, build
from PIL import Image
from sample_images import make_image

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.curation.checks.issues import (
    Thresholds,
    _group_duplicates,
    choose_kept,
    curation_path,
    duplicate_group_of,
    duplicate_groups,
    exact_duplicates,
    flag_files,
    flag_issues,
    flagged_duplicates,
    hash_pairs,
    keep_image,
    keep_reason,
    load_duplicate_of,
    load_kept_by_hand,
    load_thresholds,
    map_links,
    save_thresholds,
)
from activelabel.curation.checks.quality import hamming, measure_images
from activelabel.curation.similarity.index import SimilarityStore
from activelabel.curation.summary import suggest_exclusions, summary
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import EXCLUDED, ImageRecord, Manifest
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
    assert "small" in suggest_exclusions(manifest)


def test_excluded_are_ignored(tmp_path):
    manifest = build(tmp_path)
    measure_images(manifest)
    manifest.set_status(["dark"], EXCLUDED, "x")
    counts = flag_issues(manifest, LIMITS)
    assert counts["dark"] == 0 and manifest.get("dark").issues == []
    assert summary(manifest)["totals"] == {"images": 7, "active": 6, "excluded": 1, "measured": 6}


def test_thresholds_roundtrip(tmp_path):
    assert load_thresholds(tmp_path) == Thresholds()
    save_thresholds(tmp_path, Thresholds(min_side=100, dark=30.0))
    loaded = load_thresholds(tmp_path)
    assert loaded.min_side == 100 and loaded.dark == 30.0 and loaded.bright == Thresholds().bright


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

        def find(x, parent=parent):
            while parent[x] != x:
                x = parent[x]
            return x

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


def test_a_threshold_out_of_its_limits_is_a_coded_error():
    """The Limits panel showed "dark must be between 0 and 255." in English inside the pt interface."""
    with pytest.raises(CodedError) as caught:
        Thresholds(dark=-5)
    assert caught.value.code == "curation_threshold_range"
    assert caught.value.params == {"threshold": "dark", "min": 0, "max": 255}
    with pytest.raises(CodedError) as caught:
        Thresholds(min_side=10.5)
    assert caught.value.code == "curation_threshold_not_whole"
    with pytest.raises(CodedError) as caught:
        Thresholds(bright="x")  # type: ignore[arg-type]
    assert caught.value.code == "curation_threshold_not_number"


def test_contradictory_limits_are_refused_and_a_saved_pair_is_ignored(tmp_path):
    """#340: dark above bright, or blur_floor above blur_ceiling, flagged almost every image."""
    for kwargs, low, high in (
        ({"dark": 200, "bright": 10}, "dark", "bright"),
        ({"blur_floor": 500, "blur_ceiling": 5}, "blur_floor", "blur_ceiling"),
    ):
        with pytest.raises(CodedError) as caught:
            Thresholds(**kwargs)
        assert caught.value.code == "curation_threshold_order"
        assert caught.value.params == {"low": low, "high": high}
    assert Thresholds(dark=100, bright=100).dark == 100  # equal limits do not contradict each other
    write_json(curation_path(tmp_path), {"thresholds": {"dark": 200, "bright": 10, "min_side": 300}})
    loaded = load_thresholds(tmp_path)  # an older version saved the pair: both go back to the defaults
    assert (loaded.dark, loaded.bright, loaded.min_side) == (Thresholds().dark, Thresholds().bright, 300)
    write_json(curation_path(tmp_path), {"thresholds": {"dark": 250, "bright": 255}})
    assert load_thresholds(tmp_path).dark == 250  # a valid pair is kept though one value is above a default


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


def test_the_embedding_distance_has_limits():
    with pytest.raises(CodedError):
        Thresholds(embedding_distance=0.5)
    assert Thresholds(embedding_distance=0).embedding_distance == 0.0


def test_hash_pairs_yields_the_close_pairs_with_their_bits():
    hashes = ["0" * 16, "0" * 15 + "3", "f" * 16]
    found = {(a, b): bits for a, b, bits in hash_pairs(hashes, 2)}
    assert found == {(0, 1): 2}
    assert not list(hash_pairs(hashes, 1))
    assert {(a, b) for a, b, _ in hash_pairs(hashes, 64)} == {(0, 1), (0, 2), (1, 2)}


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
    assert "c" not in suggest_exclusions(manifest)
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


def test_exact_duplicates_count_the_extra_copies_at_distance_zero(tmp_path):
    manifest = _three_copies(tmp_path)
    assert exact_duplicates(manifest) == 1  # "same" repeats "big"; "near" is 4 bits away
    assert exact_duplicates(Manifest(tmp_path / "empty")) == 0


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
