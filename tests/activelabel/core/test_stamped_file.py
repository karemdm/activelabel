"""Values saved with the stamps of the files they were made from (``core.stamped_file``, #3242)."""

import time

from activelabel.core import stamped_file
from activelabel.core.stamped_file import StampedFile
from activelabel.core.storage import write_json

OLD = time.time_ns() - 60 * 10**9  # a file changed a minute ago


def test_a_value_is_read_back_after_a_start_while_its_stamp_is_the_same(tmp_path):
    path = tmp_path / "kept.json"
    first = StampedFile(path)
    first.put("1", (OLD, 10), {"name": "A"}, OLD)
    first.save()
    again = StampedFile(path)  # the next start of the server
    assert again.get("1", [OLD, 10]) == {"name": "A"}
    assert again.get("1", (OLD, 11)) is None and again.get("2", (OLD, 10)) is None


def test_nothing_is_kept_while_a_file_just_changed(tmp_path):
    kept = StampedFile(tmp_path / "kept.json")
    kept.put("1", (time.time_ns(), 10), {"name": "A"}, time.time_ns())
    kept.save()
    assert not (tmp_path / "kept.json").exists() and kept.get("1", (OLD, 10)) is None


def test_a_file_of_another_version_or_damaged_is_not_used(tmp_path, monkeypatch):
    path = tmp_path / "kept.json"
    write_json(path, {"version": "0.0.0-other", "entries": {"1": {"stamp": [OLD, 10], "value": 1}}})
    assert StampedFile(path).get("1", (OLD, 10)) is None
    path.write_text("{not json", encoding="utf-8")
    assert StampedFile(path).get("1", (OLD, 10)) is None
    monkeypatch.setattr(stamped_file, "__version__", "0.0.0-other")
    write_json(path, {"version": "0.0.0-other", "entries": {"1": {"stamp": [OLD, 10], "value": 1}}})
    assert StampedFile(path).get("1", (OLD, 10)) == 1


def test_saving_leaves_out_the_keys_gone_and_writes_only_after_a_change(tmp_path):
    path = tmp_path / "kept.json"
    kept = StampedFile(path)
    kept.put("1", (OLD, 1), 1, OLD)
    kept.put("2", (OLD, 2), 2, OLD)
    kept.save(["1", "2"])
    written = path.stat().st_mtime_ns
    kept.save(["1", "2"])
    assert path.stat().st_mtime_ns == written  # nothing new: not written again
    kept.save(["2"])
    again = StampedFile(path)
    assert again.get("1", (OLD, 1)) is None and again.get("2", (OLD, 2)) == 2
