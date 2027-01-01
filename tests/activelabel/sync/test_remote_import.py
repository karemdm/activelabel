"""remote_import"""

import logging
import tempfile
import weakref
from functools import partial

import pytest
from make_video import make_video
from sync_fakes import SETTINGS, FakeRemote

from activelabel.images.manifest import Manifest
from activelabel.images.video import VideoStore
from activelabel.sync import remote_import
from activelabel.sync.contract import ToolError
from activelabel.workspace.projects import ProjectStore
from activelabel.workspace.tasks_store import ImageTask, TaskStore


def test_video_of_a_task_without_its_video_falls_back_to_images(tmp_path):
    plain = ImageTask(1, "Images", "2026-01-01T00:00:00+00:00")
    gone = ImageTask(2, "Clip", "2026-01-01T00:00:00+00:00", source={"video": "0" * 16, "stop": 9, "step": 1})
    assert remote_import.video_of(tmp_path, plain) is None
    assert remote_import.video_of(tmp_path, gone) is None


def test_video_is_sent_under_its_original_name(tmp_path):
    store = VideoStore(tmp_path)
    store.folder.mkdir(parents=True, exist_ok=True)
    tmp = make_video(store.folder / "upload.mp4", frames=30)
    info = store.add("abbey_road.mp4", ".mp4", tmp, "a" * 16, tmp.stat().st_size)
    task = ImageTask(
        1, "Clip", "2026-01-01T00:00:00", source={"video": info.id, "start": 0, "stop": 29, "step": 3}
    )
    path, selection = remote_import.video_of(tmp_path, task)
    assert path.name == f"{'a' * 16}.mp4" and selection["name"] == "abbey_road.mp4" and selection["step"] == 3
    thinned = ImageTask(2, "Clip", "2026-01-01T00:00:00", source={**task.source, "skipped": [3, 6]})
    assert remote_import.video_of(tmp_path, thinned) is None  # not one frame every step: sent as images


def test_a_damaged_video_store_is_logged_and_the_frames_are_sent_as_images(tmp_path, caplog):
    (tmp_path / "videos.json").write_text("{not json", encoding="utf-8")
    task = ImageTask(3, "Clip", "2026-01-01T00:00:00", source={"video": "a" * 16, "stop": 9, "step": 1})
    with caplog.at_level("WARNING", logger="activelabel.sync.constants"):
        assert remote_import.video_of(tmp_path, task) is None
    assert "Video store" in caplog.text and "damaged" in caplog.text


def test_a_video_that_is_gone_is_not_a_warning(tmp_path, caplog):
    task = ImageTask(4, "Clip", "2026-01-01T00:00:00", source={"video": "b" * 16, "stop": 9, "step": 1})
    with caplog.at_level("WARNING", logger="activelabel.sync.constants"):
        assert remote_import.video_of(tmp_path, task) is None
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


def _frames(remote: FakeRemote, count: int) -> list[dict]:
    """``count`` remote frames of task ``7`` (distinct PNGs) as the items ``import_remote_task`` takes."""
    for i in range(count):
        remote.frame_bytes[("7", i)] = remote._png()
    return [{"key": f"7:{i}", "name": f"f{i}.png", "labels": []} for i in range(count)]


def _import(tmp_path, remote, items):
    store = ProjectStore(tmp_path / "projects")
    project = store.create("Pets", "", "detection", ["cat"])
    spec = {"remote_task": "7", "name": "Clip", "job_size": None}
    args = (store, project.id, "cvat", SETTINGS, remote, spec, items, {}, {})
    return store, project, args


def test_import_remote_task_stores_every_frame_and_leaves_no_scratch_files(tmp_path, monkeypatch):
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(scratch))
    remote = FakeRemote()
    store, project, args = _import(tmp_path, remote, _frames(remote, 4))
    ticks: list[int] = []
    assert remote_import.import_remote_task(*args, on_frame=lambda: ticks.append(1)) == 1
    assert len(ticks) == 4 and len(Manifest(store.dir(project.id)).all()) == 4
    assert [t.name for t in TaskStore(store.dir(project.id)).load()] == ["Clip"]
    assert list(scratch.iterdir()) == []


def test_a_failed_download_leaves_no_images_and_no_task(tmp_path, monkeypatch):
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(scratch))
    remote = FakeRemote()
    items = _frames(remote, 4)
    del remote.frame_bytes[("7", 2)]  # the third frame cannot be downloaded
    store, project, args = _import(tmp_path, remote, items)
    with pytest.raises((KeyError, ToolError)):
        remote_import.import_remote_task(*args)
    assert Manifest(store.dir(project.id)).all() == []
    assert not (store.dir(project.id) / "tasks.json").exists()
    assert list(scratch.iterdir()) == []


class _Frame(bytearray):
    """A buffer that can be counted while alive (bytes cannot be weakly referenced)."""


def _tracked_frame(alive, most, original, settings, task_id, frame):
    """``frame`` that notes how many frames are alive at once."""
    data = _Frame(original(settings, task_id, frame))
    alive.append(weakref.ref(data))
    most[0] = max(most[0], sum(1 for r in alive if r() is not None) + 1)
    return data


def test_frames_are_not_all_held_in_memory(tmp_path):
    remote = FakeRemote()
    items = _frames(remote, 12)
    alive: list[weakref.ref] = []
    most = [0]
    remote.frame = partial(_tracked_frame, alive, most, remote.frame)
    store, project, args = _import(tmp_path, remote, items)
    remote_import.import_remote_task(*args)
    assert len(Manifest(store.dir(project.id)).all()) == 12
    assert most[0] <= 2, f"{most[0]} frames were held at once"
