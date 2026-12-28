"""upload"""

import io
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

from activelabel.sync.contract import ToolError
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
    assert data["files"][0][1][0] == "x/one.jpg"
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
