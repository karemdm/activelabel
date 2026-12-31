import hashlib

import numpy as np

from activelabel.core.storage import write_json
from activelabel.datasets import leaks
from activelabel.datasets.leaks import MAX_EXAMPLES, exact_pairs, file_digest, find_leaks
from activelabel.images.curation_record import curation_path
from activelabel.images.manifest import ImageRecord
from activelabel.images.similarity_index import SimilarityStore


def record(i, size=10, phash="", video="", file=None):
    return ImageRecord(i, f"{i}.png", file or f"images/{i}.png", 8, 8, size, "t", phash=phash, video=video)


def write(pdir, rec, content):
    path = pdir / rec.file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


def test_file_digest_is_the_content_hash_and_empty_for_a_missing_file(tmp_path):
    (tmp_path / "a").write_bytes(b"abc")
    assert file_digest(tmp_path / "a") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    assert file_digest(tmp_path / "missing") == ""


def test_exact_pairs_only_across_parts_and_only_same_content(tmp_path):
    recs = [record(i, n, video="v") for i, n in (("a", 3), ("b", 3), ("c", 3), ("d", 4))]  # frames
    for rec, content in zip(recs, [b"xyz", b"xyz", b"xyz", b"xyzw"], strict=True):
        write(tmp_path, rec, content)
    where = {"a": "train", "b": "train", "c": "test", "d": "test"}
    assert sorted(exact_pairs(tmp_path, recs, where)) == [("a", "c"), ("b", "c")]
    write(tmp_path, recs[2], b"xyQ")  # same size, other content
    leaks._DIGESTS.clear()
    assert exact_pairs(tmp_path, recs, where) == []


def test_images_are_compared_by_id_and_only_frames_are_read(tmp_path, monkeypatch):
    """The id of an image is its content hash: 20 000 images are compared without opening a file (#1951)."""
    still = record(hashlib.sha256(b"same").hexdigest()[:16], 4)
    other = record(hashlib.sha256(b"else").hexdigest()[:16], 4)
    frame, lone = record("f" * 16, 4, video="v"), record("e" * 16, 9, video="v")
    for rec, content in ((still, b"same"), (other, b"else"), (frame, b"same"), (lone, b"lone")):
        write(tmp_path, rec, content)
    read = []
    real = leaks.file_digest
    monkeypatch.setattr(leaks, "file_digest", lambda path: read.append(path.name) or real(path))
    where = {still.id: "train", other.id: "test", frame.id: "test", lone.id: "val"}
    assert exact_pairs(tmp_path, [still, other, frame, lone], where) == [(still.id, frame.id)]
    assert read == [frame.file.split("/")[-1]], "only the frame of a size shared with another part is read"
    read.clear()
    assert exact_pairs(tmp_path, [still, other], where) == [] and read == []


def test_find_leaks_reports_each_pair_once_with_its_strongest_kind(tmp_path):
    a, b = record("a", 3, phash="0" * 16, video="v"), record("b", 3, phash="0" * 16, video="v")
    c, d = record("c", 5, phash="f" * 16), record("d", 6, phash="f" * 15 + "e")
    e = record("e", 7, phash="00ff00ff00ff00ff")
    write(tmp_path, a, b"one")
    write(tmp_path, b, b"one")
    records = {r.id: r for r in (a, b, c, d, e)}
    where = {"a": "train", "b": "val", "c": "train", "d": "test", "e": "test"}
    report = find_leaks(tmp_path, records, where, ["train", "val", "test"])
    assert report["checked"] == ["exact", "phash"]
    assert report["pairs"] == 2 and report["images"] == 4
    assert report["by_kind"] == {"exact": 1, "phash": 1, "map": 0}
    assert report["by_parts"] == [
        {"parts": ["train", "val"], "pairs": 1},
        {"parts": ["train", "test"], "pairs": 1},
    ]
    first, second = report["examples"]
    assert (first["a"], first["b"], first["kind"]) == ("a", "b", "exact")
    assert (second["a"], second["b"], second["kind"], second["distance"]) == ("c", "d", "phash", 1.0)
    assert report["unchecked"] == {"phash": 0, "map": 5}


def test_find_leaks_uses_the_map_embeddings_only_across_parts(tmp_path):
    ids = ["a", "b", "c", "d"]
    vectors = np.array([[1, 0], [1, 0.001], [0, 1], [0.001, 1]], dtype=np.float32)
    SimilarityStore(tmp_path).save_vectors(ids, vectors, "test")
    records = {i: record(i, size=n, video="v" if i in "ab" else "") for n, i in enumerate(ids)}
    where = {"a": "fold0", "b": "fold1", "c": "test", "d": "test"}  # c and d are alike but in one part
    report = find_leaks(tmp_path, records, where, ["test", "fold0", "fold1"])
    assert "map" in report["checked"] and report["pairs"] == 1
    pair = report["examples"][0]
    assert (pair["a"], pair["b"], pair["kind"], pair["parts"], pair["video"]) == (
        "a",
        "b",
        "map",
        ["fold0", "fold1"],
        True,
    )
    write_json(curation_path(tmp_path), {"thresholds": {"embedding_distance": 0}})
    assert find_leaks(tmp_path, records, where, ["test", "fold0", "fold1"])["pairs"] == 0  # 0 turns it off


def test_examples_are_capped_but_counted(tmp_path):
    records = {f"i{n}": record(f"i{n}", size=n, phash="0" * 16) for n in range(30)}
    where = {i: ("train" if n % 2 else "val") for n, i in enumerate(records)}
    report = find_leaks(tmp_path, records, where, ["train", "val", "test"])
    assert report["pairs"] == 15 * 15 and len(report["examples"]) == min(MAX_EXAMPLES, 225)


def test_copy_groups_join_chains_of_pairs_largest_first():
    groups = leaks.copy_groups([("b", "a"), ("c", "b"), ("x", "y"), ("d", "c")])
    assert groups == [["a", "b", "c", "d"], ["x", "y"]]
    assert leaks.copy_groups([]) == []


def test_find_leaks_keeps_the_groups_of_every_pair(tmp_path):
    records = {i: record(i, size=n, phash="0" * 16) for n, i in enumerate("abc")}
    where = {"a": "train", "b": "val", "c": "test"}
    report = find_leaks(tmp_path, records, where, ["train", "val", "test"])
    assert report["copies"] == [["a", "b", "c"]]
