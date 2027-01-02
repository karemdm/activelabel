"""upload"""

import io
from dataclasses import replace
from typing import Any

import pytest
from cvat_fake import FakeCvatServer
from cvat_remote_cases import (
    SETTINGS,
    FakeCvat,
    Resp,
    cvat,  # noqa: F401  (pytest fixtures)
    make_images,
    project,
    seeded,
)

from activelabel.labels.model import Label
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat import api as cvat_api
from activelabel.sync.cvat import upload
from activelabel.sync.cvat.remote import CvatRemote


def test_add_uploads_waits_and_maps_keys(cvat: FakeCvat, tmp_path: Any) -> None:
    pid, _ = seeded(cvat)
    images = make_images(tmp_path, ["x/one.jpg", "two.jpg", "three.jpg"])
    keys = CvatRemote().add(SETTINGS, str(pid), project(), images)
    tid = int(keys["id0"].split(":")[0])
    assert keys == {"id0": f"{tid}:0", "id1": f"{tid}:1", "id2": f"{tid}:2"}
    data = next(c for c in cvat.calls if c[1] == f"/api/tasks/{tid}/data")[2]
    assert data["data"] == {"image_quality": 95, "sorting_method": "predefined"}
    assert [f[0] for f in data["files"]] == ["client_files[0]", "client_files[1]", "client_files[2]"]
    assert data["files"][0][1][0] == "one.jpg"  # CVAT keeps the file name without its folders (#4390)
    assert cvat.polls >= 2  # waited for "finished"
    shapes = cvat.tasks[tid]["ann"]["shapes"]
    assert [s["frame"] for s in shapes] == [0, 2]
    assert shapes[0]["points"] == [0.0, 0.0, 100.0, 100.0]  # 0.5 * 200, 1.0 * 100 (frame size from meta)
    assert cvat.tasks[tid]["project_id"] == pid


def test_add_uses_task_status_on_old_cvat(cvat: FakeCvat, tmp_path: Any) -> None:
    cvat.status_only = True
    pid, _ = seeded(cvat)
    keys = CvatRemote().add(SETTINGS, str(pid), project(), make_images(tmp_path, ["a.jpg"]))
    assert keys["id0"].endswith(":0")


class SecondDataFails:
    """``POST /api/tasks/{id}/data`` that works for the first task and fails with a 500 after."""

    def __init__(self, real):
        self.real, self.calls = real, 0

    def __call__(self, kw, t):
        self.calls += 1
        return self.real(kw, t) if self.calls == 1 else Resp(500, {})


def test_add_hands_over_each_task_sent_before_a_later_one_fails(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4521: the keys of the tasks already sent are not lost with the failure of a later task."""
    monkeypatch.setattr(cvat_api, "BATCH", 1)
    monkeypatch.setattr(upload, "BATCH", 1)
    monkeypatch.setattr(cvat, "post_data", SecondDataFails(cvat.post_data))
    pid, _ = seeded(cvat)
    created: list[str] = []
    sent: list[tuple[str, dict[str, str]]] = []
    with pytest.raises(ToolError, match="error 500"):
        CvatRemote().add(
            SETTINGS,
            str(pid),
            project(),
            make_images(tmp_path, ["a.jpg", "b.jpg"]),
            on_created=created.append,
            on_sent=lambda tid, keys: sent.append((tid, keys)),
        )
    assert len(created) == 2  # each task is reported before its images are sent
    assert sent == [(created[0], {"id0": f"{created[0]}:0"})]  # the first task, complete
    assert int(created[0]) in cvat.tasks and int(created[1]) not in cvat.tasks  # the failed one is deleted


def test_failed_task_creation_deletes_the_new_task(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(FakeCvat, "post_data", lambda self, kw, t: Resp(500, {}))
    before = set(cvat.tasks)
    with pytest.raises(ToolError, match="error 500"):
        CvatRemote().add_task(SETTINGS, str(pid), project(), "T", None, make_images(tmp_path, ["a.jpg"]))
    assert set(cvat.tasks) == before  # the half-made task is gone
    assert any(c[0] == "DELETE" for c in cvat.calls)


@pytest.mark.parametrize(
    "body", [{"name": "x"}, {"name": "x", "project_id": None}, {"name": "x", "project_id": 0}]
)
def test_a_task_without_project_is_refused_before_any_request(cvat: FakeCvat, body: dict[str, Any]) -> None:
    api = CvatRemote._api(SETTINGS)
    with pytest.raises(ToolError, match="outside a project"):
        api.request("POST", "/api/tasks", json=body)
    assert not cvat.calls and not cvat.tasks


def test_a_task_with_project_is_created(cvat: FakeCvat) -> None:
    pid, _ = seeded(cvat)
    answer = CvatRemote._api(SETTINGS).request("POST", "/api/tasks", json={"name": "ok", "project_id": pid})
    assert cvat.tasks[answer["id"]]["project_id"] == pid


def test_failed_cleanup_keeps_the_original_error(
    cvat: FakeCvat, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, _ = seeded(cvat)
    monkeypatch.setattr(FakeCvat, "post_data", lambda self, kw, t: Resp(500, {}))
    cvat.fail[("DELETE", "/api/tasks")] = 500
    with pytest.raises(ToolError, match="error 500 on /api/tasks/\\d+/data"):
        CvatRemote().add_task(SETTINGS, str(pid), project(), "T", None, make_images(tmp_path, ["a.jpg"]))


def test_the_strict_fake_makes_a_video_task_of_an_uploaded_video(monkeypatch: pytest.MonkeyPatch) -> None:
    """The video of a task goes up with its selection: one entry in the meta, one frame per step (#3472)."""
    server = FakeCvatServer().install(monkeypatch)
    info = server.add_project("P", ["car"])
    base = "https://cvat.test/api"
    made = server.request("POST", f"{base}/tasks", json={"name": "clip", "project_id": info["id"]}).json()
    data = {"image_quality": 95, "start_frame": 0, "stop_frame": 120, "frame_filter": "step=30"}
    files = [("client_files[0]", ("car.mp4", io.BytesIO(b"not decoded"), "video/mp4"))]
    answer = server.request("POST", f"{base}/tasks/{made['id']}/data", data=data, files=files)
    assert answer.status_code == 202
    meta = server.get(f"{base}/tasks/{made['id']}/data/meta").json()
    assert [f["name"] for f in meta["frames"]] == ["car.mp4"] and meta["frame_filter"] == "step=30"
    assert server.get(f"{base}/tasks/{made['id']}").json()["size"] == 5


def _video_images(tmp_path: Any, count: int) -> list[Any]:
    """Images of a video project: one per selected frame, the first and the third with a box."""
    return make_images(tmp_path, [f"clip_frame_{i * 30:06d}.jpg" for i in range(count)])


def _strict_server(monkeypatch: pytest.MonkeyPatch) -> tuple[FakeCvatServer, int]:
    """A strict fake CVAT with one project with the class ``cat`` and no waiting between checks."""
    monkeypatch.setattr(upload, "wait_between_checks", lambda s: None)
    monkeypatch.setattr(cvat_api, "wait_between_checks", lambda s: None)
    server = FakeCvatServer().install(monkeypatch)
    return server, int(server.add_project("P", ["cat"])["id"])


def test_add_task_of_a_video_sends_the_video_and_maps_frame_to_image(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    server, pid = _strict_server(monkeypatch)
    video = tmp_path / "content-id.mp4"
    video.write_bytes(b"not decoded")
    selection = {"start": 0, "stop": 120, "step": 30, "name": "sub/car.mp4"}
    task, keys = CvatRemote().add_task(
        SETTINGS, str(pid), project(), "clip", 2, _video_images(tmp_path, 5), (video, selection)
    )
    tid = int(task.id)
    assert keys == {f"id{i}": f"{tid}:{i}" for i in range(5)}  # frame i is image i, in order
    assert any(r.method == "POST" and r.path.endswith(f"/tasks/{tid}/data") for r in server.requests)
    meta = server.get(f"https://cvat.test/api/tasks/{tid}/data/meta").json()
    assert [f["name"] for f in meta["frames"]] == ["car.mp4"]  # the original name, not the content id
    assert meta["size"] == 5 and meta["frame_filter"] == "step=30"
    shapes = server.annotations(tid)["shapes"]
    assert sorted(s["frame"] for s in shapes) == [0, 2, 4]  # the labels of images 0, 2 and 4
    assert shapes[0]["points"] == [0.0, 0.0, 32.0, 48.0]  # relative box on the 64x48 video frames


def test_add_task_of_a_video_without_a_selection_name_uses_the_file_name(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    server, pid = _strict_server(monkeypatch)
    video = tmp_path / "walk.mp4"
    video.write_bytes(b"x")
    task, keys = CvatRemote().add_task(
        SETTINGS, str(pid), project(), "walk", None, _video_images(tmp_path, 2), (video, {"stop": 1})
    )
    meta = server.get(f"https://cvat.test/api/tasks/{task.id}/data/meta").json()
    assert [f["name"] for f in meta["frames"]] == ["walk.mp4"] and meta["frame_filter"] == ""
    assert list(keys.values()) == [f"{task.id}:0", f"{task.id}:1"]


def test_add_task_of_a_video_refuses_a_different_number_of_frames(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    """CVAT makes 4 frames of a selection of 5 (a shorter video): the jobs would not match."""
    _, pid = _strict_server(monkeypatch)
    monkeypatch.setattr(
        upload.CvatUpload, "_frames", lambda self, api, tid: [{"width": 64, "height": 48}] * 4
    )
    video = tmp_path / "car.mp4"
    video.write_bytes(b"x")
    with pytest.raises(ToolError, match="made 4 frames .* the task has 5") as raised:
        CvatRemote().add_task(
            SETTINGS,
            str(pid),
            project(),
            "clip",
            None,
            _video_images(tmp_path, 5),
            (video, {"start": 0, "stop": 120, "step": 30}),
        )
    assert raised.value.code == "cvat_frames_mismatch"
    assert raised.value.params == {"frames": 4, "expected": 5}


def test_a_video_task_that_lost_a_frame_is_sent_as_images(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    """A frame of the selection was deleted for good: the 4 left go as images, in order (#4318)."""
    server, pid = _strict_server(monkeypatch)
    video = tmp_path / "car.mp4"
    video.write_bytes(b"x")
    images = _video_images(tmp_path, 5)
    images = [(replace(rec, frame=i * 30), f, labels) for i, (rec, f, labels) in enumerate(images)]
    for _, f, _ in images:
        f.write_bytes(FakeCvatServer.png(64, 48))
    del images[2]
    task, keys = CvatRemote().add_task(
        SETTINGS, str(pid), project(), "clip", 2, images, (video, {"start": 0, "stop": 120, "step": 30})
    )
    tid = int(task.id)
    assert keys == {rec.id: f"{tid}:{i}" for i, (rec, _, _) in enumerate(images)}
    meta = server.get(f"https://cvat.test/api/tasks/{tid}/data/meta").json()
    assert [f["name"] for f in meta["frames"]] == [rec.name for rec, _, _ in images]


@pytest.mark.parametrize(
    ("frames", "count", "whole"),
    [
        ([0, 30, 60, 90, 120], 5, True),
        ([0, 30, 90, 120], 4, False),
        ([0, 30, 60, 90, 150], 5, False),
        ([None] * 5, 5, True),
        ([None] * 4, 4, False),
    ],
)
def test_whole_selection_compares_the_frames_or_else_the_count(tmp_path: Any, frames, count, whole) -> None:
    images = _video_images(tmp_path, count)
    batch = [(replace(rec, frame=f), p, labels) for f, (rec, p, labels) in zip(frames, images, strict=True)]
    assert upload.whole_selection(batch, {"start": 0, "stop": 120, "step": 30}) is whole


def _mapped_images(tmp_path: Any, count: int) -> list[Any]:
    """``count`` real PNG images (the strict fake reads their size)."""
    images = make_images(tmp_path, [f"m{i}.png" for i in range(count)])
    for _, f, _ in images:
        f.write_bytes(FakeCvatServer.png(20, 10))
    return images


def test_a_task_with_uneven_jobs_keeps_them_in_cvat_with_the_job_file_mapping(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    """#4317: jobs of 3, 1 and 2 images (one emptied job in between) are the jobs of the CVAT task."""
    server, pid = _strict_server(monkeypatch)
    images = _mapped_images(tmp_path, 6)
    task, keys = CvatRemote().add_task(SETTINGS, str(pid), project(), "T", 3, images, None, [3, 0, 1, 2])
    tid = int(task.id)
    assert [(j["start_frame"], j["stop_frame"]) for j in server.jobs_of(tid)] == [(0, 2), (3, 3), (4, 5)]
    assert [(j.n, j.start, j.stop) for j in task.jobs] == [(1, 0, 2), (2, 3, 3), (3, 4, 5)]
    assert keys == {rec.id: f"{tid}:{i}" for i, (rec, _, _) in enumerate(images)}
    data = server.calls("POST", f"/api/tasks/{tid}/data")[0].body
    assert "sorting_method" not in data and data["job_file_mapping[1][0]"] == "m3.png"
    assert server.tasks[tid].segment_size == 0


def test_a_cvat_that_refuses_the_job_file_mapping_gets_jobs_of_job_size(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    """#4317: the refused task is deleted and the task goes again with segment_size."""
    server, pid = _strict_server(monkeypatch)
    server.mapping = False
    task, _ = CvatRemote().add_task(
        SETTINGS, str(pid), project(), "T", 3, _mapped_images(tmp_path, 6), None, [3, 1, 2]
    )
    assert [(j.start, j.stop) for j in task.jobs] == [(0, 2), (3, 5)]
    assert list(server.tasks) == [int(task.id)]  # the refused one is gone
    assert len(server.calls("DELETE", "/api/tasks/")) == 1


def test_only_a_refused_mapping_falls_back() -> None:
    assert upload.mapping_refused(ToolError("x", "cvat_error", http=400))
    assert upload.mapping_refused(ToolError("x", "cvat_processing_failed"))
    assert not upload.mapping_refused(ToolError("x", "cvat_error", http=500))
    assert not upload.mapping_refused(ToolError("x", "cvat_login_failed"))


@pytest.mark.parametrize("job_sizes", [None, [2, 0, 2]])
def test_images_in_folders_are_sent_by_file_name_as_cvat_keeps_them(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any, job_sizes: list[int] | None
) -> None:
    """#4390: CVAT drops the folders of an uploaded name; a name seen twice gets the image id in front."""
    server, pid = _strict_server(monkeypatch)
    images = make_images(tmp_path, ["clip/frame_0.png", "clip/frame_1.png", "a/x.png", "b\\x.png"])
    for _, f, _ in images:
        f.write_bytes(FakeCvatServer.png(20, 10))
    task, keys = CvatRemote().add_task(SETTINGS, str(pid), project(), "T", 2, images, None, job_sizes)
    tid = int(task.id)
    assert keys == {rec.id: f"{tid}:{i}" for i, (rec, _, _) in enumerate(images)}
    names = [f["name"] for f in server.get(f"https://cvat.test/api/tasks/{tid}/data/meta").json()["frames"]]
    assert names == ["frame_0.png", "frame_1.png", "x.png", "id3_x.png"]
    assert [(j.start, j.stop) for j in task.jobs] == [(0, 1), (2, 3)]


def test_4362_the_annotations_of_a_new_task_send_a_track_made_here_as_a_track() -> None:
    frames = [{"width": 100, "height": 100}] * 3
    per = {
        0: [Label("cat", bbox=[0.0, 0.0, 0.1, 0.1], track=5), Label("dog", bbox=[0.5, 0.5, 0.1, 0.1])],
        1: [Label("cat", bbox=[0.1, 0.0, 0.1, 0.1], track=5, interpolated=True)],
        2: [Label("cat", bbox=[0.2, 0.0, 0.1, 0.1], track=5)],
    }
    body = upload.annotations_body(per, frames, {"cat": 1, "dog": 2})
    assert [(s["frame"], s["label_id"]) for s in body["shapes"]] == [(0, 2)]
    (track,) = body["tracks"]
    assert [s["frame"] for s in track["shapes"]] == [0, 2] and track["label_id"] == 1
    assert body["version"] == 0 and body["tags"] == []
