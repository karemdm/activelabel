"""Tests of the activity (jobs) endpoints (``activelabel.web.jobs_api``)."""

import time

from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels import AnnotationSet, Label, save_annotations
from activelabel.tasks import Task


def setup(tmp_path, task="segmentation", with_labels=True):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    upload(client, 1, paths)
    ids = [r.id for r in state.manifest(1).all()]
    if with_labels:
        images = {
            ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.4, 0.3], polygons=[POLY]), Label("dog", polygons=[POLY])],
            ids[1]: [Label("cat", polygons=[POLY])],
            ids[2]: [],
        }
        gt = AnnotationSet(Task(task), ["cat", "dog"], images, {"format": "coco"})
        save_annotations(state.store.dir(1), gt)
    return client, state, ids


POLY = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.4]]


def test_cancel_unknown_job(tmp_path):
    client, _ = make_client(tmp_path)
    assert client.post("/api/jobs/nope/cancel").status_code == 404


def test_clear_jobs(tmp_path):
    client, state, _ = setup(tmp_path, with_labels=False)
    job = state.jobs.submit(1, "x", lambda progress: {})
    while job.status not in ("done", "failed"):
        time.sleep(0.01)
    assert client.delete("/api/projects/1/jobs").json() == {"removed": 1}
    assert client.get("/api/projects/1/jobs").json() == []
    assert client.delete("/api/projects/9/jobs").status_code == 404
