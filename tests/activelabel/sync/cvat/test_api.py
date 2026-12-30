"""api"""

import io
import threading
import time
import zipfile
from functools import partial, partialmethod
from typing import Any

import pytest
from cvat_remote_cases import (
    REAL_SLEEP,
    SETTINGS,
    FakeCvat,
    Resp,
    add_in_a_job,
    cvat,  # noqa: F401  (pytest fixtures)
    kf,
    make_images,
    project,
    read,
    seeded,
    still_processing,
    tracked,
    video_task,
    wait_until,
)

from activelabel.jobs.jobs import JobManager
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat import api as cvat_api
from activelabel.sync.cvat import http as cvat_http
from activelabel.sync.cvat import media, upload
from activelabel.sync.cvat.api import meta_frames
from activelabel.sync.cvat.remote import CvatRemote


def test_add_batches_and_duplicate_names(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cvat_api, "BATCH", 2)
    monkeypatch.setattr(upload, "BATCH", 2)
    pid, _ = seeded(cvat)
    images = make_images(tmp_path, ["same.jpg", "same.jpg", "c.jpg"])
    keys = CvatRemote().add(SETTINGS, str(pid), project(), images)
    assert len({k.split(":")[0] for k in keys.values()}) == 2  # two tasks
    assert keys["id0"].endswith(":0") and keys["id1"].endswith(":1") and keys["id2"].endswith(":0")
    first = next(c for c in cvat.calls if c[0] == "POST" and c[1].endswith("/data"))[2]
    assert [f[1][0] for f in first["files"]] == ["same.jpg", "id1_same.jpg"]


def test_add_times_out_and_reports_failure(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(cvat_api, "MAX_POLLS", 3)
    monkeypatch.setattr(upload, "MAX_POLLS", 3)
    monkeypatch.setattr(FakeCvat, "get_request", lambda self, kw, rq: Resp(200, {"status": "started"}))
    with pytest.raises(ToolError, match="too long"):
        CvatRemote().add(SETTINGS, str(pid), project(), make_images(tmp_path, ["a.jpg"]))
    failed = Resp(200, {"status": "failed", "message": "bad image"})
    monkeypatch.setattr(FakeCvat, "get_request", lambda self, kw, rq: failed)
    with pytest.raises(ToolError, match="bad image"):
        CvatRemote().add(SETTINGS, str(pid), project(), make_images(tmp_path, ["a.jpg"]))


def test_cancel_stops_a_job_that_waits_for_cvat(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(cvat_api, "wait_between_checks", REAL_SLEEP)
    monkeypatch.setattr(upload, "wait_between_checks", REAL_SLEEP)
    monkeypatch.setattr(cvat_api, "POLL_INTERVAL", 30.0)  # a long pause: only the cancel ends it
    monkeypatch.setattr(upload, "POLL_INTERVAL", 30.0)
    monkeypatch.setattr(FakeCvat, "get_request", still_processing)
    cvat.polls = 0
    jobs = JobManager()
    job = jobs.submit(7, "sync_apply", partial(add_in_a_job, pid, make_images(tmp_path, ["a.jpg"])))
    wait_until(lambda: cvat.polls >= 1)
    started = time.monotonic()
    jobs.cancel(job.id)
    wait_until(lambda: job.status == "cancelled")
    assert job.status == "cancelled" and time.monotonic() - started < 2.0
    assert cvat.polls == 1
    assert not any(c[0] == "GET" and c[1].endswith("/status") for c in cvat.calls)


def test_a_cancelled_job_does_not_poll_cvat_again(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(FakeCvat, "get_request", still_processing)
    # the job is canceled during the first pause; the pause waits until the job is known
    submitted: dict[str, Any] = {}
    known = threading.Event()
    cancel_on_pause = lambda seconds: known.wait(5) and jobs.cancel(submitted["job"].id)  # noqa: E731
    monkeypatch.setattr(cvat_api, "wait_between_checks", cancel_on_pause)
    monkeypatch.setattr(upload, "wait_between_checks", cancel_on_pause)
    cvat.polls = 0
    jobs = JobManager()
    job = jobs.submit(7, "sync_apply", partial(add_in_a_job, pid, make_images(tmp_path, ["a.jpg"])))
    submitted["job"] = job
    known.set()
    wait_until(lambda: job.status == "cancelled")
    assert job.status == "cancelled" and cvat.polls == 1


def test_waits_outside_a_job_still_end_after_max_polls(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(cvat_api, "wait_between_checks", REAL_SLEEP)
    monkeypatch.setattr(upload, "wait_between_checks", REAL_SLEEP)
    monkeypatch.setattr(cvat_api, "POLL_INTERVAL", 0.0)
    monkeypatch.setattr(upload, "POLL_INTERVAL", 0.0)
    monkeypatch.setattr(cvat_api, "MAX_POLLS", 2)
    monkeypatch.setattr(upload, "MAX_POLLS", 2)
    monkeypatch.setattr(FakeCvat, "get_request", still_processing)
    with pytest.raises(ToolError, match="too long"):
        CvatRemote().add(SETTINGS, str(pid), project(), make_images(tmp_path, ["a.jpg"]))


def test_track_rectangle_is_interpolated_between_keyframes_and_continues(cvat: FakeCvat) -> None:
    pid, _ = tracked(cvat, [kf(0, [0, 0, 10, 10]), kf(4, [40, 0, 50, 10])])
    labels = read(pid)
    assert all(len(x) == 1 and x[0].label == "cat" and x[0].track == 42 for x in labels)
    assert [lb[0].bbox[0] for lb in labels] == pytest.approx([0, 0.1, 0.2, 0.3, 0.4, 0.4])


def test_track_outside_hides_and_next_keyframe_shows_again(cvat: FakeCvat) -> None:
    pid, _ = tracked(
        cvat,
        [kf(0, [0, 0, 10, 10]), kf(2, [20, 0, 30, 10], outside=True), kf(4, [40, 0, 50, 10])],
    )
    labels = read(pid)
    assert [bool(x) for x in labels] == [True, True, False, False, True, True]
    assert labels[1][0].bbox[0] == 0  # held until the outside keyframe, not interpolated


def test_track_ending_outside_stays_hidden(cvat: FakeCvat) -> None:
    pid, _ = tracked(cvat, [kf(1, [0, 0, 10, 10]), kf(3, [0, 0, 10, 10], outside=True)])
    assert [bool(x) for x in read(pid)] == [False, True, True, False, False, False]


def test_track_polygon_uses_previous_keyframe(cvat: FakeCvat) -> None:
    a = kf(0, [0, 0, 50, 0, 50, 50], "polygon")
    b = kf(3, [10, 10, 60, 10, 60, 60], "polygon")
    pid, _ = tracked(cvat, [a, b], nframes=4)
    polys = [x[0].polygons for x in read(pid, Task.SEGMENTATION)]
    assert polys[1] == polys[2] == polys[0] != polys[3]


def test_video_task_meta_lists_every_frame():
    meta = {
        "size": 3,
        "start_frame": 30,
        "frame_filter": "step=15",
        "frames": [{"width": 640, "height": 480, "name": "clip.mp4"}],
    }
    frames = meta_frames(meta)
    assert [f["name"] for f in frames] == [
        "clip_frame_000030.jpg",
        "clip_frame_000045.jpg",
        "clip_frame_000060.jpg",
    ]
    assert all(f["width"] == 640 for f in frames)
    images = {
        "size": 2,
        "frames": [{"width": 1, "height": 1, "name": "a.jpg"}, {"width": 2, "height": 2, "name": "b.jpg"}],
    }
    assert meta_frames(images) == images["frames"]


def _second_upload_fails(self: FakeCvat, uploads: list[str], real: Any, kw: dict[str, Any], t: str) -> Resp:
    """``post_data`` that answers with a server error from the second upload on."""
    uploads.append(t)
    return real(self, kw, t) if len(uploads) == 1 else Resp(500, {})


def test_failed_upload_of_a_later_batch_deletes_only_that_task(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(cvat_api, "BATCH", 1)
    monkeypatch.setattr(upload, "BATCH", 1)
    uploads: list[str] = []
    monkeypatch.setattr(
        FakeCvat, "post_data", partialmethod(_second_upload_fails, uploads, FakeCvat.post_data)
    )
    before = set(cvat.tasks)
    with pytest.raises(ToolError, match="error 500"):
        CvatRemote().add(SETTINGS, str(pid), project(), make_images(tmp_path, ["a.jpg", "b.jpg"]))
    (first,) = set(cvat.tasks) - before  # the first batch stays, the half-made second one is gone
    assert str(first) == uploads[0]


def test_video_source_streams_the_backup_to_disk_in_chunks(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    tid = video_task(cvat, ["task.json", "data/clip.mp4"])
    big = bytes(range(256)) * 1200
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("data/clip.mp4", big)
    cvat.backup_zip = buf.getvalue()
    monkeypatch.setattr(cvat_api, "DOWNLOAD_CHUNK", 64 * 1024)
    monkeypatch.setattr(media, "DOWNLOAD_CHUNK", 64 * 1024)
    found = CvatRemote().video_source(SETTINGS, str(tid), tmp_path / "dl")
    assert found is not None and found[0].read_bytes() == big
    sent = [kw for _, p, kw in cvat.calls if p.startswith("/api/backup/")]
    assert sent and sent[0].get("stream") is True
    assert cvat.last_download.chunk_sizes == [64 * 1024] and cvat.last_download.closed
    assert not (tmp_path / "dl" / "backup.zip").exists()


class _Page(Resp):
    """A 200 answer that is an HTML page, as a web app or a login page of a proxy gives."""

    def __init__(self, content_type: str) -> None:
        super().__init__(200, None)
        self.content = b"<html>Welcome</html>"
        self.headers = {"Content-Type": content_type}

    def json(self) -> Any:
        raise ValueError("not json")


def test_a_web_page_is_not_the_cvat_api(cvat: FakeCvat, monkeypatch: pytest.MonkeyPatch) -> None:
    """An address that answers 200 with an HTML page is refused, not reported as connected."""
    page = _Page("text/html; charset=utf-8")
    monkeypatch.setattr(FakeCvat, "request", lambda self, method, url, **kw: page)
    with pytest.raises(ToolError) as caught:
        CvatRemote().check(SETTINGS)
    assert caught.value.code == "cvat_not_api"
    with pytest.raises(ToolError) as caught:
        CvatRemote().audit(SETTINGS)
    assert caught.value.code == "cvat_not_api"


def test_a_call_has_a_short_connect_timeout_and_keeps_its_read_timeout(cvat: FakeCvat) -> None:
    """#3936: a wrong port is reported in a few seconds; a slow answer still has the long timeout."""
    pid, _ = seeded(cvat)
    api = cvat_api.Api(SETTINGS)
    api.request("GET", f"/api/projects/{pid}")
    api.request("GET", f"/api/projects/{pid}", timeout=cvat_api.UPLOAD_TIMEOUT)
    connect = cvat_http.CONNECT_TIMEOUT
    assert [c[2]["timeout"] for c in cvat.calls[-2:]] == [
        (connect, cvat_api.TIMEOUT),
        (connect, cvat_api.UPLOAD_TIMEOUT),
    ]
