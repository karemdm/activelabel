"""media"""

import zipfile
from typing import Any

import pytest
import requests
from cvat_fake import FakeCvatServer
from cvat_remote_cases import (
    SETTINGS,
    FakeCvat,
    Resp,
    broken_stream,
    cancelled_stream,
    cvat,  # noqa: F401  (pytest fixtures)
    make_images,
    project,
    seeded,
    video_task,
)

from activelabel.sync.contract import ToolError
from activelabel.sync.cvat import upload
from activelabel.sync.cvat.media import CvatMedia, on_server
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


def test_video_source_downloads_the_backup_from_the_set_up_server_only(cvat: FakeCvat, tmp_path: Any) -> None:
    tid = video_task(cvat, ["task.json", "data/clip.mp4"])
    cvat.backup_origin = "http://inner-host:8080"  # the fake answers only on cvat.test: the login stays there
    found = CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "dl")
    assert found is not None and found[0].read_bytes() == b"video-bytes"
    assert ("GET", f"/api/backup/bk{tid}.zip") in [(m, p) for m, p, _ in cvat.calls]


def test_on_server_keeps_path_and_query_on_the_set_up_host() -> None:
    server = "https://cvat.test:8443/cvat"
    assert on_server(server, "/api/x?a=1") == "https://cvat.test:8443/cvat/api/x?a=1"
    assert on_server(server, "http://evil.test/api/b.zip?t=2") == "https://cvat.test:8443/api/b.zip?t=2"
    assert on_server(server, "https://user:pw@evil.test") == "https://cvat.test:8443/"


def test_extract_video_refuses_a_backup_entry_named_with_a_drive(tmp_path: Any) -> None:
    archive = tmp_path / "b.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("data/Z:evil.mp4", b"x")
    dest = tmp_path / "dest"
    dest.mkdir()
    with pytest.raises(ToolError) as caught:
        CvatMedia._extract_video(archive, dest, [{"name": "Z:evil.mp4"}], (0, 1, 1))
    assert caught.value.code == "cvat_backup_invalid"
    assert list(dest.iterdir()) == []


def _video_task(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> tuple[FakeCvatServer, str]:
    """A strict fake CVAT with a video task of 3 frames (made by the uploader) and its task id."""
    monkeypatch.setattr(upload, "wait_between_checks", lambda s: None)
    server = FakeCvatServer().install(monkeypatch)
    pid = server.add_project("P", ["cat"])["id"]
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"x")
    images = make_images(tmp_path, ["a.jpg", "b.jpg", "c.jpg"])
    task, _ = CvatRemote().add_task(SETTINGS, str(pid), project(), "clip", None, images, (video, {"stop": 2}))
    return server, str(task.id)


def test_frame_downloads_the_original_image_of_one_frame(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    server, tid = _video_task(monkeypatch, tmp_path)
    data = CvatMedia().frame(SETTINGS, tid, 1)
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    asked = server.calls("GET", f"/api/tasks/{tid}/data")[-1]
    assert asked.params == {"type": "frame", "number": "1", "quality": "original"}


def test_frame_of_a_frame_the_task_does_not_have_is_a_readable_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    _, tid = _video_task(monkeypatch, tmp_path)
    with pytest.raises(ToolError, match=f"error 400 while downloading frame 9 of task {tid}") as caught:
        CvatMedia().frame(SETTINGS, tid, 9)
    assert (caught.value.code, caught.value.params) == ("cvat_download_failed", {"http": 400})


def test_frame_of_a_task_that_is_gone_is_a_404(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    server, tid = _video_task(monkeypatch, tmp_path)
    server.fail[("GET", f"/api/tasks/{tid}/data")] = 404
    with pytest.raises(ToolError) as caught:
        CvatMedia().frame(SETTINGS, tid, 0)
    assert caught.value.params == {"http": 404}


class _Dead:
    """A session whose every request fails to connect."""

    def get(self, *args: Any, **kwargs: Any) -> Any:
        """Fail like a network that is down."""
        raise requests.ConnectionError("pw-secret leaked?")


def test_frame_without_a_network_does_not_repeat_the_exception(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(requests, "Session", _Dead)
    with pytest.raises(ToolError) as caught:
        CvatMedia().frame(SETTINGS, "7", 0)
    assert caught.value.code == "cvat_unreachable" and "pw-secret" not in str(caught.value)
