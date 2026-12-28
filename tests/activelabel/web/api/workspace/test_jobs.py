"""Tests of the activity (jobs) endpoints (``activelabel.web.api.workspace.jobs``)."""

import json
import threading
import time

from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task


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


def test_cancel_a_job_of_the_runner(tmp_path):
    client, state = make_client(tmp_path)
    stop, asked = threading.Event(), []
    job_id = state.runner.enqueue_tool(
        1,
        "analysis",
        lambda progress: stop.wait(5),
        {},
        device="cpu",
        on_cancel=lambda: asked.append(stop.set()),
    )
    response = client.post(f"/api/jobs/{job_id}/cancel")
    assert response.status_code == 200 and response.json()["id"] == job_id and asked == [None]


def test_clear_jobs(tmp_path):
    client, state, _ = setup(tmp_path, with_labels=False)
    job = state.jobs.submit(1, "x", lambda progress: {})
    while job.status not in ("done", "failed"):
        time.sleep(0.01)
    assert client.delete("/api/projects/1/jobs").json() == {"removed": 1}
    assert client.get("/api/projects/1/jobs").json() == []
    assert client.delete("/api/projects/9/jobs").status_code == 404


def test_a_job_of_the_runner_and_one_from_before_a_restart_have_details(tmp_path):
    client, state = make_client(tmp_path)
    stop = threading.Event()
    job_id = state.runner.enqueue_tool(
        1, "similarity", lambda progress: stop.wait(5) and {}, {}, device="cpu"
    )
    running = client.get(f"/api/jobs/{job_id}")
    assert running.status_code == 200 and running.json()["kind"] == "similarity"
    stop.set()
    job = state.runner.tool_job(job_id)
    while job.status != "done" or state.history.get(job_id) is None:
        time.sleep(0.01)
    restarted, _ = make_client(tmp_path)
    after = restarted.get(f"/api/jobs/{job_id}")
    assert after.status_code == 200 and after.json()["status"] == "done"
    assert restarted.get("/api/jobs/nope").status_code == 404


def test_a_finished_training_has_details_like_a_job(tmp_path):
    """The address of a finished training of the list (``?job=run-1-1``) opens its details (#3271)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    run_dir = state.store.dir(1) / "runs" / "r1"
    run_dir.mkdir(parents=True)
    run = {"number": 1, "status": "done", "created": "2020-01-01T00:00:00+00:00"}
    run.update(started="2020-01-01T00:00:10+00:00", finished="2020-01-01T00:01:10+00:00")
    (run_dir / "run.json").write_text(json.dumps(run), encoding="utf-8")
    found = client.get("/api/jobs/run-1-1")
    assert found.status_code == 200
    assert {k: found.json()[k] for k in ("kind", "status", "project_id", "started", "finished")} == {
        "kind": "training",
        "status": "done",
        "project_id": 1,
        "started": "2020-01-01T00:00:10+00:00",
        "finished": "2020-01-01T00:01:10+00:00",
    }
    assert client.get("/api/jobs/run-1-9").status_code == 404  # no such training
    assert client.get("/api/jobs/run-7-1").status_code == 404  # no such project
