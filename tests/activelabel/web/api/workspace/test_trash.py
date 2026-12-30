"""Tests of the trash endpoints (``activelabel.web.api.workspace.trash``)."""

import time

from api_client import make_client, upload
from sample_images import make_image

from activelabel.fiftyone_bridge import pending_drops
from activelabel.fiftyone_bridge.names import record_name
from activelabel.training.inference import sam_click
from activelabel.web.api.workspace import storage as storage_api
from activelabel.web.api.workspace import trash as trash_api
from activelabel.web.core import project_trash


def _files(folder):
    return sorted(str(p.relative_to(folder)) for p in folder.rglob("*") if p.is_file())


def _project(tmp_path, client, name="Cats"):
    pid = client.post("/api/projects", json={"name": name, "task": "detection", "classes": ["cat"]}).json()[
        "id"
    ]
    paths = [make_image(tmp_path / f"in/{name}{i}.png", seed=i) for i in range(2)]
    assert upload(client, pid, paths).json()["added"] == 2
    return pid


def _delete(client, pid, name="Cats"):
    answer = client.request("DELETE", f"/api/projects/{pid}", json={"confirm_name": name})
    assert answer.status_code == 200, answer.text
    return answer.json()["trash"]


def _finished(state, project_id):
    jobs = state.jobs.list(project_id)
    for job in jobs:
        for _ in range(500):
            if job.status in ("done", "failed", "cancelled"):
                break
            time.sleep(0.01)
    return jobs


def test_delete_then_restore_gives_the_project_back_with_every_file(tmp_path):
    client, state = make_client(tmp_path)
    pid = _project(tmp_path, client)
    before = _files(state.store.dir(pid))
    copy = _delete(client, pid)
    listed = client.get("/api/trash").json()
    assert [p["id"] for p in listed["projects"]] == [copy] and listed["bytes"] > 0
    assert client.get("/api/trash?sizes=false").json()["bytes"] == 0
    assert client.get(f"/api/projects/{pid}").status_code == 404
    assert client.post(f"/api/trash/{copy}/restore").json() == {"id": pid, "name": "Cats"}
    assert _files(state.store.dir(pid)) == before
    assert client.get(f"/api/projects/{pid}").json()["counts"]["images"] == 2
    assert client.get("/api/trash").json() == {"projects": [], "bytes": 0}
    assert client.post(f"/api/trash/{copy}/restore").json()["code"] == "trash_copy_not_found"


def test_restore_under_a_new_name_when_another_project_took_it(tmp_path):
    client, _ = make_client(tmp_path)
    copy = _delete(client, _project(tmp_path, client))
    client.post("/api/projects", json={"name": "cats", "task": "detection"})
    taken = client.post(f"/api/trash/{copy}/restore")
    assert taken.status_code == 409 and taken.json()["code"] == "project_name_taken"
    assert client.post(f"/api/trash/{copy}/restore", json={"name": "Cats (2)"}).json()["name"] == "Cats (2)"


def test_the_storage_counts_the_trash_until_it_is_emptied(tmp_path):
    client, state = make_client(tmp_path)
    client.app.include_router(storage_api.router)
    keep = _project(tmp_path, client, "Keep")
    _delete(client, _project(tmp_path, client), "Cats")
    _delete(client, _project(tmp_path, client, "Dogs"), "Dogs")
    assert client.get(f"/api/projects/{keep}/storage").json()["trash"] > 0
    assert client.request("DELETE", "/api/trash", json={}).json()["code"] == "confirm_required"
    bare = client.request("DELETE", "/api/trash")  # no body at all: the same 400, not a 422
    assert bare.status_code == 400 and bare.json()["code"] == "confirm_required"
    assert sorted(client.request("DELETE", "/api/trash", json={"confirm": True}).json()["deleted"]) == [2, 3]
    assert project_trash.wait_for_removals()  # the files go after the answer (#3140)
    assert client.get(f"/api/projects/{keep}/storage").json()["trash"] == 0
    assert not any(state.store.deleted_dir.iterdir())
    assert sorted(p.name for p in state.store.root.iterdir() if p.name.isdigit()) == [str(keep)]


def test_deleting_for_good_removes_the_folder_and_drops_the_fiftyone_dataset(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    pid = _project(tmp_path, client)
    record_name(state.store.dir(pid), "activelabel-1-abc12345")
    dropped = []
    monkeypatch.setattr(trash_api, "FIFTYONE", True)
    monkeypatch.setattr(
        trash_api.bridge_datasets, "delete_dataset", lambda *args: dropped.append(args) or True
    )
    embedding = sam_click.root(state.settings.workspace) / "cache" / "m" / str(pid) / "a.npz"
    embedding.parent.mkdir(parents=True)
    embedding.write_bytes(b"x")
    copy = _delete(client, pid)
    assert dropped == [] and state.jobs.list(pid) == []  # in the trash the dataset stays
    assert embedding.exists()  # and the embeddings, for a restore
    refused = client.request("DELETE", f"/api/trash/{copy}", json={})
    assert refused.status_code == 400 and refused.json()["code"] == "confirm_required"
    assert client.request("DELETE", f"/api/trash/{copy}").status_code == 400  # no body: not a 422
    assert client.request("DELETE", f"/api/trash/{copy}", json={"confirm": True}).json() == {"deleted": pid}
    [job] = _finished(state, pid)
    assert (job.kind, job.status, job.result) == (trash_api.DROP_DATASET, "done", {"dataset_deleted": True})
    assert dropped == [(state.store.dir(pid), pid, "activelabel-1-abc12345")]
    assert pending_drops.pending(state.settings.workspace) == {}  # dropped: off the list
    assert project_trash.wait_for_removals()  # the files go after the answer (#3140)
    assert [p.name for p in state.store.root.iterdir() if p.name != "next_id.json"] == [".deleted"]
    assert not any(state.store.deleted_dir.iterdir())
    assert not embedding.parent.exists()
    gone = client.request("DELETE", f"/api/trash/{copy}", json={"confirm": True})
    assert gone.status_code == 404


def test_deleting_for_good_touches_fiftyone_only_when_it_is_installed_and_used(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    dropped = []
    monkeypatch.setattr(trash_api.bridge_datasets, "delete_dataset", lambda *args: dropped.append(args))
    never = _delete(client, _project(tmp_path, client))
    used_pid = _project(tmp_path, client, "Used")
    record_name(state.store.dir(used_pid), "activelabel-2-abcd1234")
    used = _delete(client, used_pid, "Used")
    monkeypatch.setattr(trash_api, "FIFTYONE", True)
    client.request("DELETE", f"/api/trash/{never}", json={"confirm": True})
    assert state.jobs.list(1) == []
    monkeypatch.setattr(trash_api, "FIFTYONE", False)
    client.request("DELETE", f"/api/trash/{used}", json={"confirm": True})
    assert dropped == [] and state.jobs.list(used_pid) == []


def _rename_in_use(path, target):
    raise PermissionError(f"in use: {path}")


def test_a_file_in_use_keeps_the_project_where_it_is_and_says_so(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    pid = _project(tmp_path, client)
    before = _files(state.store.dir(pid))
    monkeypatch.setattr("activelabel.core.storage.time.sleep", lambda seconds: None)
    monkeypatch.setattr("pathlib.Path.rename", _rename_in_use)
    answer = client.request("DELETE", f"/api/projects/{pid}", json={"confirm_name": "Cats"})
    monkeypatch.undo()
    assert (answer.status_code, answer.json()["code"]) == (409, "project_file_in_use")
    assert _files(state.store.dir(pid)) == before
    assert client.get("/api/trash").json() == {"projects": [], "bytes": 0}
    copy = _delete(client, pid)  # once the file is free the same request works

    monkeypatch.setattr("activelabel.core.storage.time.sleep", lambda seconds: None)
    monkeypatch.setattr("pathlib.Path.rename", _rename_in_use)
    restored = client.post(f"/api/trash/{copy}/restore")
    forever = client.request("DELETE", f"/api/trash/{copy}", json={"confirm": True})
    emptied = client.request("DELETE", "/api/trash", json={"confirm": True})
    monkeypatch.undo()
    assert [a.json()["code"] for a in (restored, forever, emptied)] == ["project_file_in_use"] * 3
    assert [p["id"] for p in client.get("/api/trash").json()["projects"]] == [copy]  # still there, whole
    assert client.post(f"/api/trash/{copy}/restore").json() == {"id": pid, "name": "Cats"}
    assert _files(state.store.dir(pid)) == before


def test_a_failed_drop_stays_listed_and_is_tried_again_at_start(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    pid = _project(tmp_path, client)
    record_name(state.store.dir(pid), "activelabel-1-abc12345")
    monkeypatch.setattr(trash_api, "FIFTYONE", True)
    monkeypatch.setattr(trash_api.bridge_datasets, "delete_dataset", lambda *args: 1 / 0)
    copy = _delete(client, pid)
    client.request("DELETE", f"/api/trash/{copy}", json={"confirm": True})
    [job] = _finished(state, pid)
    assert job.status == "failed"  # never silent: the Activity shows it
    assert pending_drops.pending(state.settings.workspace) == {"activelabel-1-abc12345": pid}
    dropped = []
    monkeypatch.setattr(
        trash_api.bridge_datasets, "delete_dataset", lambda *args: dropped.append(args[2]) or True
    )
    assert trash_api.retry_pending_drops(state) == 1
    deadline = time.monotonic() + 10
    while pending_drops.pending(state.settings.workspace) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert dropped == ["activelabel-1-abc12345"]
    assert pending_drops.pending(state.settings.workspace) == {}


def test_nothing_is_retried_without_fiftyone(tmp_path, monkeypatch):
    _, state = make_client(tmp_path)
    pending_drops.add(state.settings.workspace, "activelabel-9-x", 9)
    monkeypatch.setattr(trash_api, "FIFTYONE", False)
    assert trash_api.retry_pending_drops(state) == 0
