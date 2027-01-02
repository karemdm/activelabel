"""Tests of the JSON storage helpers."""

import hashlib
import json
import os as _os
import threading
import time
from dataclasses import dataclass
from functools import partial

import pytest
from raisers import Raises

from activelabel.core import storage
from activelabel.training.environment import weights_cache
from activelabel.training.runs import auto_resume


def _flaky_replace(real, calls, src, dst):
    """Fail the first two replaces of ``a.json`` as Windows does for a file in use; the rest go through."""
    if not str(dst).endswith("a.json"):  # the work queue may write its own files
        return real(src, dst)
    calls.append(1)
    if len(calls) < 3:
        raise PermissionError("in use")
    real(src, dst)


def test_replace_retried_while_windows_reports_file_in_use(tmp_path, monkeypatch):
    real, calls = _os.replace, []

    monkeypatch.setattr(storage.os, "replace", partial(_flaky_replace, real, calls))
    monkeypatch.setattr(storage, "RETRY_DELAY", 0)
    storage.write_json(tmp_path / "a.json", {"x": 1})
    assert storage.read_json(tmp_path / "a.json") == {"x": 1} and len(calls) == 3


def test_damaged_json_names_the_file(tmp_path):
    bad = tmp_path / "annotations.json"
    bad.write_text('{"images": ', encoding="utf-8")
    with pytest.raises(ValueError, match="annotations.json is damaged"):
        storage.read_json(bad)
    assert storage.read_json(tmp_path / "missing.json", 5) == 5


def test_json_of_the_wrong_shape_is_a_damaged_file(tmp_path):
    path = tmp_path / "tasks.json"
    assert storage.check_shape(path, {"next_id": 1, "tasks": []}, dict, ("next_id", "tasks"))["next_id"] == 1
    assert storage.check_shape(path, [], list) == []
    with pytest.raises(
        storage.DamagedFile, match="tasks.json is damaged.*expected a JSON object, found list"
    ) as found:
        storage.check_shape(path, [], dict)
    assert found.value.file == "tasks.json"
    with pytest.raises(storage.DamagedFile, match="missing next_id"):
        storage.check_shape(path, {"tasks": []}, dict, ("next_id", "tasks"))
    with pytest.raises(storage.DamagedFile, match="expected a JSON list, found dict"):
        storage.check_shape(tmp_path / "images.json", {"images": []}, list)


@dataclass
class _Box:
    name: str
    size: int = 0


def test_stamped_adds_the_version_first_to_objects_only(tmp_path):
    out = storage.stamped(tmp_path / "tasks.json", {"a": 1})
    assert list(out) == [storage.FORMAT_KEY, "a"] and out[storage.FORMAT_KEY] == storage.FORMAT_VERSION
    assert storage.stamped(tmp_path / "images.json", [1, 2]) == [1, 2]
    assert storage.stamped(tmp_path / "n.json", 7) == 7


def test_stamped_keeps_an_existing_version_and_unversioned_files(tmp_path):
    data = {storage.FORMAT_KEY: 5, "a": 1}
    assert storage.stamped(tmp_path / "tasks.json", data) is data
    for name in storage.UNVERSIONED_FILES:
        plain = {"a": 1}
        assert storage.stamped(tmp_path / name, plain) is plain


def test_write_json_puts_the_version_first_and_skips_unversioned_files(tmp_path):
    storage.write_json(tmp_path / "tasks.json", {"next_id": 1, "tasks": []})
    assert list(json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8"))) == [
        storage.FORMAT_KEY,
        "next_id",
        "tasks",
    ]
    for name in ("project.json", "links.json", "pulled.json"):
        storage.write_json(tmp_path / name, {"a": 1})
        assert json.loads((tmp_path / name).read_text(encoding="utf-8")) == {"a": 1}


def test_read_json_drops_the_version_of_any_release_and_keeps_unknown_keys(tmp_path):
    path = tmp_path / "tasks.json"
    path.write_text(json.dumps({storage.FORMAT_KEY: 99, "next_id": 1, "future": [1]}), encoding="utf-8")
    assert storage.read_json(path) == {"next_id": 1, "future": [1]}
    path.write_text("[1, 2]", encoding="utf-8")
    assert storage.read_json(path) == [1, 2]


def test_known_fields_drops_unknown_keys():
    assert storage.known_fields(_Box, {"name": "a", "size": 2, "extra": 1}) == {"name": "a", "size": 2}


class _Builds:
    """A builder for :func:`storage.cached_read` that counts its runs."""

    def __init__(self) -> None:
        self.runs = 0

    def __call__(self, path):
        self.runs += 1
        return storage.read_json(path)


def _written_long_ago(path):
    """Date a file a minute back, as if it had been written then (the cache keeps only settled files)."""
    then = time.time() - 60
    _os.utime(path, (then, then))


def test_a_second_write_in_the_same_tick_is_seen(tmp_path):
    """Two writes of the same size within one tick of the file clock keep the stamp: never cached."""
    path = tmp_path / "state.json"
    path.write_text('{"a": 1}', encoding="utf-8")
    stamp = storage.file_stamp(path)
    assert storage.cached_read(path, storage.read_json, "same") == {"a": 1}
    path.write_text('{"a": 2}', encoding="utf-8")
    _os.utime(path, ns=(stamp[0], stamp[0]))  # the same stamp as before
    assert storage.cached_read(path, storage.read_json, "same") == {"a": 2}


def test_cached_read_builds_again_only_when_the_file_changed(tmp_path):
    path = tmp_path / "state.json"
    build = _Builds()
    assert storage.cached_read(path, build, "count") is None  # no file: nothing kept
    assert storage.cached_read(path, build, "count") is None and build.runs == 2
    storage.write_json(path, {"a": 1})
    assert storage.cached_read(path, build, "count") == {"a": 1} and build.runs == 3  # just written: not kept
    _written_long_ago(path)
    first = storage.cached_read(path, build, "count")
    assert first == {"a": 1} and storage.cached_read(path, build, "count") is first and build.runs == 4
    storage.write_json(path, {"a": 22})
    _written_long_ago(path)
    assert storage.cached_read(path, build, "count") == {"a": 22} and build.runs == 5
    assert storage.cached_read(path, build, "other") == {"a": 22} and build.runs == 6  # another value
    assert storage.file_stamp(tmp_path / "missing") is None


def test_file_sha256_is_the_digest_of_the_whole_file(tmp_path):
    path = tmp_path / "weights.bin"
    data = b"abc" * 1_000_000  # more than one chunk
    path.write_bytes(data)
    assert storage.file_sha256(path) == hashlib.sha256(data).hexdigest()
    with pytest.raises(OSError):
        storage.file_sha256(tmp_path / "missing")


def test_write_text_is_atomic_and_leaves_no_temporary_file(tmp_path, monkeypatch):
    path = tmp_path / "sub" / "a.json"
    storage.write_text(path, '{"é": 1}')
    assert path.read_bytes() == '{"é": 1}'.encode()

    monkeypatch.setattr(storage.os, "replace", Raises(OSError("disk full")))
    with pytest.raises(OSError):
        storage.write_text(path, "new")
    assert path.read_text(encoding="utf-8") == '{"é": 1}'  # the old file stays whole
    assert [p.name for p in path.parent.iterdir()] == ["a.json"]


def test_cached_build_builds_again_when_any_of_its_files_changed(tmp_path):
    """#1959: a value made of several files is kept until one of them changes, appears or is just written."""
    first, second = tmp_path / "a.json", tmp_path / "b.json"
    runs = []
    build = lambda: runs.append(1) or len(runs)  # noqa: E731
    assert storage.cached_build((first, second), build, "n") == 1  # no file: nothing kept
    storage.write_json(first, {"a": 1})
    assert storage.cached_build((first, second), build, "n") == 2  # just written: not kept
    _written_long_ago(first)
    assert storage.cached_build((first, second), build, "n") == 3
    assert storage.cached_build((first, second), build, "n") == 3  # kept
    storage.write_json(second, {"b": 1})
    _written_long_ago(second)
    assert storage.cached_build((first, second), build, "n") == 4  # the missing file appeared
    storage.write_json(first, {"a": 22})
    _written_long_ago(first)
    assert storage.cached_build((first, second), build, "n") == 5
    assert storage.cached_build((second, first), build, "n") == 6  # other files, other value


def _cached_name(runs, path):
    """Build the name of ``path`` through ``cached_build``, noting each real build in ``runs``."""
    return storage.cached_build((path,), lambda: runs.append(path.name) or path.name, "lru")


def test_cached_build_drops_the_least_recently_used_entry(tmp_path, monkeypatch):
    """A hit makes an entry the last used: with the cache full, the one not used for longest goes."""
    monkeypatch.setattr(storage, "MAX_CACHED_READS", 2)
    paths = [tmp_path / f"{n}.json" for n in "abc"]
    runs: list[str] = []
    for path in paths:
        storage.write_json(path, {})
        _written_long_ago(path)

    get = partial(_cached_name, runs)
    get(paths[0])
    get(paths[1])
    get(paths[0])  # hit: a is now newer than b
    get(paths[2])  # the cache is full: b leaves, not a
    runs.clear()
    get(paths[0])
    assert runs == []  # a was kept
    get(paths[1])
    assert runs == ["b.json"]


def test_read_json_object_gives_an_empty_object_for_no_file_or_another_shape(tmp_path):
    path = tmp_path / "o.json"
    assert storage.read_json_object(path) == {}
    path.write_text("[1, 2]", encoding="utf-8")
    assert storage.read_json_object(path) == {}
    path.write_text('{"a": 1}', encoding="utf-8")
    assert storage.read_json_object(path) == {"a": 1}


def test_next_number_is_past_the_counter_and_the_entries_on_disk(tmp_path):
    assert storage.next_number(tmp_path, []) == 1
    assert storage.next_number(tmp_path, [1, 4]) == 5
    storage.keep_number(tmp_path, 7)  # entry 7 was deleted afterwards: its number is not given again
    assert storage.next_number(tmp_path, [1, 4]) == 8
    assert storage.read_json(tmp_path / storage.COUNTER_FILE) == {"next": 8}


def test_cached_read_resolves_an_absolute_path_once(tmp_path, monkeypatch):
    """#3140: resolving a path opens the file on Windows; the key of a kept value is worked out once."""
    path = tmp_path / "state.json"
    storage.write_json(path, {"a": 1})
    _written_long_ago(path)
    storage._absolute_resolved.cache_clear()
    calls = []
    real = storage.Path.resolve
    monkeypatch.setattr(storage.Path, "resolve", lambda self, strict=False: calls.append(self) or real(self))
    first = storage.cached_read(path, storage.read_json, "once")
    assert storage.cached_read(path, storage.read_json, "once") is first and calls == [path]
    monkeypatch.chdir(tmp_path)
    assert storage.cached_read(storage.Path("state.json"), storage.read_json, "once") is first
    assert storage.cached_read(storage.Path("state.json"), storage.read_json, "once") is first
    assert len(calls) == 3  # a relative path is resolved each time: it follows the working folder


def test_set_enabled_setting_keeps_the_rest_of_the_file(tmp_path):
    (tmp_path / "settings.json").write_text('{"other": 1}', encoding="utf-8")
    storage.set_enabled_setting(tmp_path, "settings.json", "switch", True)
    assert storage.read_json(tmp_path / "settings.json") == {"other": 1, "switch": {"enabled": True}}
    storage.set_enabled_setting(tmp_path, "settings.json", "switch", False)
    assert storage.read_json(tmp_path / "settings.json")["switch"] == {"enabled": False}


def _slow_read_json_object(real, path):
    """Read as the real function does, then wait, so two changes read the file before either writes."""
    data = real(path)
    time.sleep(0.2)
    return data


def test_two_settings_changed_at_the_same_time_both_stay_in_the_file(tmp_path, monkeypatch):
    # #3858: the automatic resume off and the cache of weights on, from two request threads
    monkeypatch.setattr(
        storage, "read_json_object", partial(_slow_read_json_object, storage.read_json_object)
    )
    barrier = threading.Barrier(2)
    changes = [
        threading.Thread(target=lambda: (barrier.wait(), auto_resume.set_enabled(tmp_path, False))),
        threading.Thread(target=lambda: (barrier.wait(), weights_cache.set_enabled(tmp_path, True))),
    ]
    for thread in changes:
        thread.start()
    for thread in changes:
        thread.join()
    data = storage.read_json(tmp_path / "settings.json")
    assert data == {"auto_resume": {"enabled": False}, "weights_cache": {"enabled": True}}


def test_update_json_object_leaves_the_file_alone_when_the_change_gives_nothing(tmp_path):
    path = tmp_path / "settings.json"
    assert storage.update_json_object(path, lambda data: None) == {} and not path.exists()
    assert storage.update_json_object(path, lambda data: {**data, "a": 1}) == {"a": 1}
    assert storage.read_json(path) == {"a": 1}


def test_json_object_lock_is_the_reentrant_lock_update_json_object_holds(tmp_path):
    path = tmp_path / "curation.json"
    lock = storage.json_object_lock(path)
    assert lock is storage.json_object_lock(path)
    with lock:  # a caller holding it can still change the file
        assert storage.update_json_object(path, lambda data: {**data, "a": 1}) == {"a": 1}
