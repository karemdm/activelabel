"""Tests of the integrity check endpoint (``activelabel.web.integrity_api``)."""

from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels import AnnotationSet, Label, save_annotations
from activelabel.tasks import Task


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
