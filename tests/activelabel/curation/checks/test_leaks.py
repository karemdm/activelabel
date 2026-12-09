import numpy as np

from activelabel.core.storage import write_json
from activelabel.curation.checks import leaks
from activelabel.curation.checks.issues import curation_path
from activelabel.curation.checks.leaks import MAX_EXAMPLES, exact_pairs, file_digest, find_leaks
from activelabel.curation.similarity.index import SimilarityStore
from activelabel.images.manifest import ImageRecord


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
    recs = [record("a", 3), record("b", 3), record("c", 3), record("d", 4)]
    for rec, content in zip(recs, [b"xyz", b"xyz", b"xyz", b"xyzw"], strict=True):
        write(tmp_path, rec, content)
    where = {"a": "train", "b": "train", "c": "test", "d": "test"}
    assert sorted(exact_pairs(tmp_path, recs, where)) == [("a", "c"), ("b", "c")]
    write(tmp_path, recs[2], b"xyQ")  # same size, other content
    leaks._DIGESTS.clear()
    assert exact_pairs(tmp_path, recs, where) == []


def test_find_leaks_reports_each_pair_once_with_its_strongest_kind(tmp_path):
    a, b = record("a", 3, phash="0" * 16), record("b", 3, phash="0" * 16)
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
