"""media"""

from typing import Any

import pytest
from cvat_remote_cases import (
    SETTINGS,
    FakeCvat,
    Resp,
    broken_stream,
    cancelled_stream,
    cvat,  # noqa: F401  (pytest fixtures)
    seeded,
    video_task,
)

from activelabel.annotate.base import ToolError
from activelabel.sync.cvat.remote import CvatRemote


def test_video_source_downloads_the_video_from_the_task_backup(cvat: FakeCvat, tmp_path: Any) -> None:
    tid = video_task(cvat, ["task.json", "annotations.json", "data/clip.mp4"])
    found = CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "dl")
    assert found is not None
    path, sel = found
    assert path == tmp_path / "dl" / "clip.mp4" and path.read_bytes() == b"video-bytes"
    assert sel == {"start": 10, "stop": 50, "step": 10}
    assert not (tmp_path / "dl" / "backup.zip").exists()
    assert ("POST", f"/api/tasks/{tid}/backup/export") in [(m, p) for m, p, _ in cvat.calls]


def test_video_source_is_none_for_image_tasks_and_errors_are_readable(cvat: FakeCvat, tmp_path: Any) -> None:
    pid, tid = seeded(cvat)
    assert CvatRemote().video_source(SETTINGS, str(tid), tmp_path) is None
    assert not any("backup" in p for _, p, _ in cvat.calls)
    vid = video_task(cvat, ["task.json"])
    with pytest.raises(ToolError, match="original video"):
        CvatRemote().video_source(SETTINGS, str(vid), tmp_path / "a")
    cvat.fail[("POST", f"/api/tasks/{vid}/backup")] = 500
    with pytest.raises(ToolError, match="500"):
        CvatRemote().video_source(SETTINGS, str(vid), tmp_path / "b")


def test_video_source_removes_the_temporary_file_when_the_download_breaks(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    tid = video_task(cvat, ["task.json", "data/clip.mp4"])
    monkeypatch.setattr(Resp, "iter_content", broken_stream)
    with pytest.raises(ToolError):
        CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "dl")
    assert not (tmp_path / "dl" / "backup.zip").exists()
    assert cvat.last_download.closed


def test_video_source_removes_the_temporary_file_on_cancel_and_bad_archive(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    tid = video_task(cvat, ["task.json", "data/clip.mp4"])
    cvat.backup_zip = b"not a zip"
    with pytest.raises(ToolError, match="not a valid archive"):
        CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "a")
    assert not (tmp_path / "a" / "backup.zip").exists()
    monkeypatch.setattr(Resp, "iter_content", cancelled_stream)
    with pytest.raises(KeyboardInterrupt):
        CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "b")
    assert not (tmp_path / "b" / "backup.zip").exists()
