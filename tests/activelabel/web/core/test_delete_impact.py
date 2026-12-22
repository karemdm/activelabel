"""Tests of what deleting a project takes with it (``activelabel.web.core.delete_impact``, #1826)."""

import threading

from api_client import make_client, upload
from sample_images import make_image

from activelabel.core.storage import write_json
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.web.core.delete_impact import busy_activity, delete_impact


def test_an_empty_project_has_nothing_to_count(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    impact = client.get("/api/projects/1/delete-impact").json()
    assert {k: v for k, v in impact.items() if k != "bytes"} == {
        "images": 0, "annotated": 0, "labels": 0, "tasks": 0, "videos": 0, "versions": 0,
        "runs": 0, "models": 0, "exports": 0, "fiftyone": False, "busy": None,
    }  # fmt: skip
    assert impact["bytes"] >= 0
    assert client.get("/api/projects/9/delete-impact").status_code == 404


def test_the_counts_and_the_disk_are_the_ones_of_the_project(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    upload(client, 1, paths)
    runs = RunStore(state.store.dir(1))
    runs.create(RunConfig(dataset=1, model="resnet18", params={"epochs": 2}))
    models = ModelStore(state.store.dir(1))
    models.path(1).mkdir(parents=True)
    write_json(models.path(1) / "model.json", {"number": 1, "created": "t", "run": 1})
    impact = delete_impact(state, state.project(1))
    assert (impact["images"], impact["runs"], impact["models"]) == (3, 1, 1)
    assert impact["bytes"] > 0 and impact["busy"] is None


def test_a_running_job_is_named_so_the_dialog_can_refuse_before_asking_the_name(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    release = threading.Event()
    state.jobs.submit_if_idle(1, "sync_plan", lambda progress: release.wait(5) and {})
    try:
        assert busy_activity(state, 1) == {"kind": "sync_plan"}
        assert client.get("/api/projects/1/delete-impact").json()["busy"] == {"kind": "sync_plan"}
        assert client.get("/api/projects/1/busy").json() == {"busy": {"kind": "sync_plan"}}
    finally:
        release.set()


def test_the_busy_check_of_an_idle_or_unknown_project(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert client.get("/api/projects/1/busy").json() == {"busy": None}
    assert client.get("/api/projects/9/busy").status_code == 404
