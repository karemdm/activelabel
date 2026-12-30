import numpy as np

from activelabel.curation.similarity import parts


def _part(folder, name, ids, dims=2):
    folder.mkdir(parents=True, exist_ok=True)
    np.savez(folder / f"part-{name}.npz", ids=np.array(ids), vectors=np.ones((len(ids), dims), np.float32))


def test_the_kept_rows_are_those_of_the_wanted_images_of_the_model(tmp_path):
    _part(parts.folder(tmp_path, "m"), "1", ["a", "b"])
    _part(parts.folder(tmp_path, "m"), "2", ["c"])
    _part(parts.folder(tmp_path, "other"), "1", ["d"])
    assert sorted(parts.kept(tmp_path, "m", {"a", "c", "d"})) == ["a", "c"]
    assert parts.kept(tmp_path, "none", {"a"}) == {}


def test_a_damaged_part_is_skipped(tmp_path, caplog):
    folder = parts.folder(tmp_path, "m")
    _part(folder, "1", ["a"])
    (folder / "part-2.npz").write_bytes(b"not a zip")
    assert list(parts.kept(tmp_path, "m", {"a"})) == ["a"]
    assert "damaged embeddings part" in caplog.text


def test_keep_only_removes_the_parts_of_the_other_models_or_all_of_them(tmp_path):
    _part(parts.folder(tmp_path, "m"), "1", ["a"])
    _part(parts.folder(tmp_path, "other"), "1", ["a"])
    parts.keep_only(tmp_path, "m")
    assert [p.name for p in (tmp_path / parts.FOLDER).iterdir()] == ["m"]
    parts.keep_only(tmp_path)
    assert not (tmp_path / parts.FOLDER).exists()
    parts.keep_only(tmp_path)  # nothing left: nothing to do


def test_the_kept_ids_are_those_of_every_readable_part_of_the_model(tmp_path):
    folder = parts.folder(tmp_path, "m")
    _part(folder, "1", ["a", "b"])
    (folder / "part-2.npz").write_bytes(b"not a zip")
    _part(parts.folder(tmp_path, "other"), "1", ["d"])
    assert parts.kept_ids(tmp_path, "m") == {"a", "b"}
    assert parts.kept_ids(tmp_path, "") == set() and parts.kept_ids(tmp_path, "none") == set()
