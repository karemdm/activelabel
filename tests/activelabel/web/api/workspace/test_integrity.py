"""Tests of the integrity check endpoints (``activelabel.web.api.workspace.integrity``)."""

import threading
from functools import partial

from api_client import make_client, upload, wait_job
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.api.workspace import integrity as integrity_api


def test_integrity_lists_missing_files_broken_versions_and_stray_annotations(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    assert upload(client, 1, paths).status_code == 200
    manifest = state.manifest(1)
    ids = [r.id for r in manifest.all()]
    images = {i: [Label("a", bbox=[0, 0, 0.5, 0.5])] for i in [*ids, "ghost"]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a"], images, {}))
    assert client.get("/api/projects/1/integrity").json()["orphan_annotations"] == ["ghost"]
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    gone = manifest.get(ids[0])
    manifest.file_path(gone).unlink()
    assert (
        client.post("/api/projects/1/images/delete", json={"ids": [ids[1]], "confirm": True}).status_code
        == 200
    )

    report = client.get("/api/projects/1/integrity").json()
    assert report["ok"] is False and report["images"] == 9
    assert report["missing_files"] == [{"id": gone.id, "name": gone.name}]
    assert report["versions"] == [{"version": 1, "not_in_project": [ids[1]], "missing_files": [gone.id]}]
    assert report["orphan_annotations"] == ["ghost"]
    assert client.get("/api/projects/1/integrity").json() == report  # reading twice changes nothing
    assert manifest.get(gone.id).id == gone.id  # the record without file is kept


def test_integrity_of_an_unknown_project_is_404(tmp_path):
    client, _ = make_client(tmp_path)
    assert client.get("/api/projects/9/integrity").status_code == 404


def _project(tmp_path, n=10):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(n)]
    assert upload(client, 1, paths).status_code == 200
    manifest = state.manifest(1)
    ids = [r.id for r in manifest.all()]
    images = {i: [Label("a", bbox=[0, 0, 0.5, 0.5])] for i in ids}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a"], images, {}))
    return client, state, manifest, ids


def test_remove_missing_needs_confirm_and_removes_the_records_and_their_annotations(tmp_path):
    client, state, manifest, ids = _project(tmp_path)
    manifest.file_path(manifest.get(ids[0])).unlink()
    url = "/api/projects/1/integrity/remove-missing"
    r = client.post(url, json={})
    assert r.status_code == 400 and r.json()["code"] == "confirm_required"
    assert len(manifest.load()) == 10  # nothing changed without confirmation
    assert client.post(url, json={"confirm": True}).json() == {"deleted": 1, "versions": []}
    assert ids[0] not in manifest.load()
    assert ids[0] not in load_annotations(state.store.dir(1)).images
    assert client.get("/api/projects/1/integrity").json()["ok"] is True


def test_remove_missing_used_by_a_version_is_409_until_the_versions_go_too(tmp_path):
    client, state, manifest, ids = _project(tmp_path)
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    manifest.file_path(manifest.get(ids[0])).unlink()
    url = "/api/projects/1/integrity/remove-missing"
    r = client.post(url, json={"confirm": True})
    assert r.status_code == 409 and r.json()["code"] == "missing_used_by_versions"
    assert r.json()["params"]["versions"] == [1] and r.json()["params"]["images"] == 1
    assert ids[0] in manifest.load()
    assert client.post(url, json={"confirm": True, "delete_versions": True}).json() == {
        "deleted": 1,
        "versions": [1],
    }
    assert client.get("/api/projects/1/datasets").json()["versions"] == []


def test_rebuild_thumbnails_removes_stray_ones_and_makes_the_missing(tmp_path):
    client, state, manifest, ids = _project(tmp_path, n=3)
    thumbs = state.store.dir(1) / "thumbs"
    thumbs.mkdir(exist_ok=True)
    (thumbs / "gone.jpg").write_bytes(b"x")
    manifest.file_path(manifest.get(ids[0])).unlink()
    job = client.post("/api/projects/1/integrity/thumbnails").json()
    assert job["kind"] == "rebuild_thumbnails"
    done = wait_job(client, 1, job["id"])
    assert done["status"] == "done" and done["result"] == {"removed": 1, "made": 2, "failed": 1}
    assert sorted(p.stem for p in thumbs.glob("*.jpg")) == sorted(ids[1:])


def test_stray_files_are_removed_after_a_confirmation_and_the_files_of_images_stay(tmp_path, monkeypatch):
    client, state, manifest, ids = _project(tmp_path, n=2)
    stray = state.store.dir(1) / "images" / "stray.png"
    stray.write_bytes(b"x" * 10)
    assert client.get("/api/projects/1/integrity").json()["orphan_files"] == ["images/stray.png"]
    assert client.post("/api/projects/1/integrity/remove-orphan-files", json={}).status_code == 400
    assert stray.exists()
    held = state.store.dir(1) / "images" / "held.png"
    held.write_bytes(b"y")
    real_unlink = type(held).unlink
    monkeypatch.setattr(type(held), "unlink", lambda p, *a, **k: _held(p, real_unlink, held, *a, **k))
    done = client.post("/api/projects/1/integrity/remove-orphan-files", json={"confirm": True})
    monkeypatch.undo()
    assert done.json() == {"removed": 1, "bytes": 10, "left": 1}
    assert not stray.exists() and held.exists()
    assert all(manifest.file_path(manifest.get(i)).exists() for i in ids)
    assert client.get("/api/projects/1/integrity").json()["orphan_files"] == ["images/held.png"]
    assert (
        client.post("/api/projects/1/integrity/remove-orphan-files", json={"confirm": True}).json()["removed"]
        == 1
    )
    assert client.get("/api/projects/1/integrity").json()["ok"] is True


def _held(path, real_unlink, held, *args, **kwargs):
    if path == held:
        raise PermissionError("in use")
    return real_unlink(path, *args, **kwargs)


def test_asking_twice_for_the_thumbnails_queues_one_job(tmp_path, monkeypatch):
    client, _, _, _ = _project(tmp_path, n=1)
    gate = threading.Event()
    monkeypatch.setattr(integrity_api, "rebuild_thumbnails", partial(_waits_for, gate))
    first = client.post("/api/projects/1/integrity/thumbnails").json()
    second = client.post("/api/projects/1/integrity/thumbnails").json()
    assert second["id"] == first["id"]
    assert [j["kind"] for j in client.get("/api/projects/1/jobs").json()].count("rebuild_thumbnails") == 1
    gate.set()
    assert wait_job(client, 1, first["id"])["status"] == "done"


def _waits_for(gate, project_dir, progress):
    gate.wait(5)
    return {}


def test_the_repairs_of_an_unknown_project_are_404(tmp_path):
    client, _ = make_client(tmp_path)
    assert client.post("/api/projects/9/integrity/remove-missing", json={"confirm": True}).status_code == 404
    assert client.post("/api/projects/9/integrity/thumbnails").status_code == 404
    assert (
        client.post("/api/projects/9/integrity/remove-orphan-files", json={"confirm": True}).status_code
        == 404
    )
