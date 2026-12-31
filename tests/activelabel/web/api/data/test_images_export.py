"""Tests of "Export N selected" of Images (``activelabel.web.api.data.images_export``)."""

import io
import zipfile

from api_client import make_client, upload
from sample_images import make_image
from training_fakes import wait_for

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task

BASE = "/api/projects/1/images/export"


def _setup(tmp_path, n=5):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(n)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a" if k % 2 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    return client, state, ids


def _finished(client, job_id):
    job = client.get(f"/api/jobs/{job_id}").json()
    return job if job["status"] in ("done", "failed", "cancelled") else None


def test_three_selected_images_are_exported_with_their_labels_now(tmp_path):
    client, _, ids = _setup(tmp_path)
    started = client.post(BASE, json={"ids": ids[:3], "format": "yolo"})
    assert started.status_code == 200, started.text
    job = started.json()
    assert job["kind"] == "images_export" and job["params"] == {"format": "yolo", "images": True, "count": 3}
    job = wait_for(lambda: _finished(client, job["id"]))
    assert job["status"] == "done" and job["result"]["images"] == 3 and job["result"]["left_out"] == 0
    response = client.get(f"{BASE}/{job['id']}")
    assert (
        response.status_code == 200
        and 'filename="P-3-images-yolo.zip"' in response.headers["content-disposition"]
    )
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    names = archive.namelist()
    assert sum(n.startswith("images/train/") for n in names) == 3
    labels = [n for n in names if n.startswith("labels/train/")]
    assert len(labels) == 3 and all(archive.read(n).decode().strip() for n in labels)
    assert "data.yaml" in names


def test_refusals_are_answered_before_any_job_starts(tmp_path):
    client, state, ids = _setup(tmp_path)
    assert client.post(BASE, json={"ids": ids, "format": "csv"}).json()["code"] == "export_csv_regression"
    unknown = client.post(BASE, json={"ids": ["nope"], "format": "coco"})
    assert unknown.json()["code"] == "export_selection_empty"
    assert client.post(BASE, json={"ids": [], "format": "coco"}).status_code == 422
    assert not [j for j in state.job_records() if j.get("kind") == "images_export"]


def test_labels_only_and_another_project_are_kept_apart(tmp_path):
    client, _, ids = _setup(tmp_path)
    job = client.post(BASE, json={"ids": ids[:2], "format": "coco", "images": False}).json()
    job = wait_for(lambda: _finished(client, job["id"]))
    names = zipfile.ZipFile(io.BytesIO(client.get(f"{BASE}/{job['id']}").content)).namelist()
    assert names == ["annotations/instances_train.json"]
    assert client.get(f"/api/projects/2/images/export/{job['id']}").status_code == 404
