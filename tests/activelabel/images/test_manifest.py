import hashlib
import json
import os
from functools import partialmethod

import pytest
from api_client import create_project, make_client, upload
from sample_images import make_image

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.core.errors import CodedError
from activelabel.images import manifest as manifest_module
from activelabel.images.manifest import ImageRecord, Manifest, frame_order, frames_of


def record(image_id, name="a.jpg"):
    return ImageRecord(image_id, name, f"images/{image_id}.jpg", 10, 8, 100, "2026-01-01T00:00:00+00:00")


def frame(image_id, video="v", number=0, seconds=0.0):
    return ImageRecord(
        image_id, f"{image_id}.jpg", "", 10, 10, 1, "", video=video, frame=number, time=seconds
    )


def test_the_frames_of_a_video_come_in_the_order_of_the_frames_and_can_be_narrowed():
    records = [
        frame("c", number=20),
        frame("a", number=0),
        frame("x", video="w"),
        frame("b", number=10),
        record("p"),
    ]
    assert frames_of(records, "v") == ["a", "b", "c"]
    assert frames_of(records, "v", {"a", "c"}) == ["a", "c"]
    assert frames_of(records, "nope") == []


def test_an_unknown_place_counts_as_zero_and_frames_at_the_same_place_follow_their_ids():
    records = [
        frame("d", number=1, seconds=0.5),
        frame("b", number=None, seconds=None),
        frame("c", number=1, seconds=0.5),
        frame("a", number=0, seconds=0.0),
        frame("e", number=1, seconds=None),
    ]
    assert frames_of(records, "v") == ["a", "b", "e", "c", "d"]
    assert frame_order(None, None, "b") == (0, 0.0, "b")
    assert sorted([frame_order(2, 0.2, "d"), frame_order(2, 0.1, "z"), frame_order(1, 9.0, "a")]) == [
        (1, 9.0, "a"),
        (2, 0.1, "z"),
        (2, 0.2, "d"),
    ]


def test_add_skips_known_ids(tmp_path):
    manifest = Manifest(tmp_path)
    assert len(manifest.add([record("a"), record("b")])) == 2
    assert [r.id for r in manifest.add([record("a"), record("c")])] == ["c"]
    assert [r.id for r in manifest.all()] == ["a", "b", "c"]


def test_add_appends_to_the_list_without_rebuilding_every_record(tmp_path, monkeypatch):
    """#1950: each batch of an import added its images by rebuilding every record of the project."""
    manifest = Manifest(tmp_path)
    manifest.add([record("a"), record("b", "b.jpg")])
    before = json.loads(manifest.path.read_text(encoding="utf-8"))
    monkeypatch.setattr(manifest_module, "_record", lambda item: pytest.fail("a record was rebuilt"))
    assert [r.id for r in manifest.add([record("b"), record("c", "c.jpg"), record("c", "d.jpg")])] == [
        "c",
        "c",
    ]
    after = json.loads(manifest.path.read_text(encoding="utf-8"))
    assert after[:2] == before[:2] and len(after) == 3 and after[2]["name"] == "d.jpg"  # the last one wins
    monkeypatch.undo()
    assert [r.name for r in Manifest(tmp_path).all()] == ["a.jpg", "b.jpg", "d.jpg"]


def test_the_readonly_lists_by_status_are_the_shared_records(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add([record("a"), record("b")])
    manifest.set_status(["a"], EXCLUDED, "blurry")
    shared = manifest.all_readonly()
    assert manifest.active_readonly() == [shared[1]] and manifest.active_readonly()[0] is shared[1]
    assert manifest.excluded_readonly()[0] is shared[0]


def test_exclude_restore_and_delete(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add([record("a"), record("b")])
    (tmp_path / "images").mkdir()
    (tmp_path / "images" / "a.jpg").write_bytes(b"x")
    assert manifest.set_status(["a", "zzz"], EXCLUDED, "blurry") == 1
    assert manifest.get("a").excluded_reason == "blurry"
    assert [r.id for r in manifest.active()] == ["b"]
    assert manifest.set_status(["a"], ACTIVE) == 1
    assert manifest.get("a").excluded_reason == ""
    assert manifest.delete(["a"]) == 1
    assert not (tmp_path / "images" / "a.jpg").exists()
    with pytest.raises(KeyError):
        manifest.get("a")


def test_update_fields(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add([record("a")])
    manifest.update({"a": {"metrics": {"brightness": 12.0}, "issues": ["dark"]}, "zzz": {"issues": []}})
    assert manifest.get("a").issues == ["dark"]
    with pytest.raises(ValueError):
        manifest.update({"a": {"file": "x"}})


def test_cached_parse_never_leaks_changes_or_hides_edits(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add(
        [ImageRecord("a", "a.png", "images/a.png", 1, 1, 1, "t", issues=["dark"], metrics={"x": 1.0})]
    )
    first = manifest.load()
    first["a"].issues.append("blurry")  # changing a loaded record must not change what is stored
    first["a"].metrics["x"] = 9.0
    assert manifest.get("a").issues == ["dark"] and manifest.get("a").metrics == {"x": 1.0}
    data = json.loads(manifest.path.read_text(encoding="utf-8"))
    data[0]["name"] = "edited by hand.png"
    manifest.path.write_text(json.dumps(data, indent=3), encoding="utf-8")  # another process changed the file
    assert manifest.get("a").name == "edited by hand.png"


def test_readonly_records_are_built_once_until_the_file_changes(tmp_path):
    """#1009: a page of the image list does not build every record again."""
    manifest = Manifest(tmp_path)
    manifest.add([record("a"), record("b")])
    first = manifest.all_readonly()
    assert [r.id for r in first] == ["a", "b"]
    assert Manifest(tmp_path).all_readonly() is first  # another Manifest of the same project shares them
    manifest.update({"a": {"issues": ["dark"]}})
    again = manifest.all_readonly()
    assert again is not first and again[0].issues == ["dark"]


def test_file_problem_finds_missing_resized_and_replaced_files(tmp_path):
    """#620: the quick check compares the size; the deep one the content (the id), except for video frames."""
    manifest = Manifest(tmp_path)
    content = b"pretend image bytes"
    image_id = hashlib.sha256(content).hexdigest()[:16]
    plain = ImageRecord(image_id, "a.png", f"images/{image_id}.png", 4, 4, len(content), "t")
    frame = ImageRecord("f" * 16, "v_0.png", "images/frame.png", 4, 4, len(content), "t", video="v1", frame=0)
    assert manifest.file_problem(plain) == "missing"
    (tmp_path / "images").mkdir()
    manifest.file_path(plain).write_bytes(content)
    manifest.file_path(frame).write_bytes(content)  # a frame's id is salted: only its size is checked
    assert manifest.file_problem(plain, deep=True) is None and manifest.file_problem(frame, deep=True) is None
    manifest.file_path(plain).write_bytes(content + b"!")
    assert manifest.file_problem(plain) == "changed"
    manifest.file_path(plain).write_bytes(content.upper())  # same size, other content
    assert manifest.file_problem(plain) is None and manifest.file_problem(plain, deep=True) == "changed"


def test_deep_check_reads_a_file_again_only_when_its_stamp_changed(tmp_path):
    """#1743: a file whose content matched is not hashed again while its modification time and size stay."""
    manifest = Manifest(tmp_path)
    content = b"pretend image bytes"
    image_id = hashlib.sha256(content).hexdigest()[:16]
    plain = ImageRecord(image_id, "a.png", f"images/{image_id}.png", 4, 4, len(content), "t")
    path = manifest.file_path(plain)
    path.parent.mkdir()
    path.write_bytes(content)
    old = 1_000_000_000_000_000_000
    os.utime(path, ns=(old, old))
    assert manifest.file_problem(plain, deep=True) is None
    path.write_bytes(content.upper())  # same size, same stamp: taken as the file already checked
    os.utime(path, ns=(old, old))
    assert manifest.file_problem(plain, deep=True) is None
    os.utime(path, ns=(old + 10**9, old + 10**9))  # another stamp: read again
    assert manifest.file_problem(plain, deep=True) == "changed"
    path.write_bytes(content)  # just written: checked, but not remembered
    assert manifest.file_problem(plain, deep=True) is None
    assert manifest_module._HASHED[path][0] == old  # still the stamp of the first check


class _CountedRecord(ImageRecord):
    """An image record that counts how many are built."""

    built = 0

    def __init__(self, *args, **kwargs) -> None:
        type(self).built += 1
        super().__init__(*args, **kwargs)


def test_get_builds_one_record_not_one_per_image(tmp_path, monkeypatch):
    """A page of thumbnails calls ``get`` once per image: no O(N) rebuild each time (#902)."""
    manifest = Manifest(tmp_path)
    manifest.save({r.id: r for r in (record(f"{k:016x}") for k in range(50))})
    monkeypatch.setattr(manifest_module, "ImageRecord", _CountedRecord)
    for k in range(10):
        assert manifest.get(f"{k:016x}").id == f"{k:016x}"
    assert _CountedRecord.built == 10
    got = manifest.get(f"{3:016x}")
    got.issues.append("dark")  # its own copy: the cache is untouched
    assert manifest.get(f"{3:016x}").issues == []
    with pytest.raises(KeyError):
        manifest.get("unknown")


def test_get_sees_a_new_save(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.save({"a": record("a")})
    assert manifest.get("a").status == ACTIVE
    changed = record("a")
    changed.status = EXCLUDED
    manifest.save({"a": changed, "b": record("b")})
    assert manifest.get("a").status == EXCLUDED and manifest.get("b").id == "b"


def test_ids_lists_every_image_in_order(tmp_path):
    manifest = Manifest(tmp_path)
    assert manifest.ids() == []
    manifest.save({"b": record("b"), "a": record("a")})
    assert manifest.ids() == ["b", "a"]


@pytest.mark.parametrize("file", ["../outside.txt", "images/../../outside.txt", "ABS"])
def test_a_stored_file_outside_the_project_is_never_read_or_removed(tmp_path, file):
    """A record from an old import of a package (#1657): nothing outside the project folder is reached."""
    project_dir = tmp_path / "project"
    outside = tmp_path / "outside.txt"
    outside.write_text("keep")
    bad = ImageRecord(
        "ab", "a.jpg", str(outside) if file == "ABS" else file, 1, 1, 4, "2026-01-01T00:00:00+00:00"
    )
    manifest = Manifest(project_dir)
    manifest.add([bad])
    assert manifest.stored_file(bad) is None
    with pytest.raises(CodedError) as caught:
        manifest.file_path(bad)
    assert caught.value.code == "image_path_unsafe"
    assert manifest.file_problem(bad) == "missing"
    assert manifest.delete(["ab"]) == 1
    assert outside.read_text() == "keep"


def test_active_ids_are_the_ids_of_the_active_images_without_records(tmp_path, monkeypatch):
    """#2142: the light routes ask only which images are active; no record is built for that."""
    manifest = Manifest(tmp_path)
    manifest.add([record("a"), record("b"), record("c")])
    manifest.set_status(["b"], EXCLUDED, "blurry")
    monkeypatch.setattr(manifest_module, "_record", lambda item: pytest.fail("a record was built"))
    assert manifest.active_ids() == ["a", "c"]


def test_has_looks_an_image_up_without_building_records(tmp_path, monkeypatch):
    manifest = Manifest(tmp_path)
    manifest.add([record("a"), record("b")])
    manifest.set_status(["b"], EXCLUDED, "blurry")
    monkeypatch.setattr(manifest_module, "_record", lambda item: pytest.fail("a record was built"))
    assert manifest.has("a") and manifest.has("b") and not manifest.has("c")


def _unlink_unless_locked(self, locked_id, real_unlink, missing_ok=False):
    """``Path.unlink`` that fails, as Windows does for a file in use, for the files of ``locked_id``."""
    if self.name.startswith(locked_id):
        raise PermissionError("in use")
    return real_unlink(self, missing_ok=missing_ok)


def test_manifest_delete_saves_even_if_a_file_is_locked(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    pid = create_project(client, "A")
    upload(client, pid, [make_image(tmp_path / f"{k}.png", seed=40 + k, fmt="PNG") for k in range(2)])
    manifest = Manifest(state.store.dir(pid))
    ids = [r.id for r in manifest.all()]
    locked = partialmethod(_unlink_unless_locked, ids[0], type(tmp_path).unlink)
    monkeypatch.setattr(type(tmp_path), "unlink", locked)
    assert manifest.delete(ids) == 2
    assert manifest.all() == []
