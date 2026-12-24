"""Tests of the ``updated`` time of a project (``activelabel.web.core.touch``, #1636)."""

import pytest
from api_client import upload
from fastapi.testclient import TestClient
from sample_images import make_image

from activelabel.core.config import Settings
from activelabel.core.storage import write_json
from activelabel.web.core.app import create_app
from activelabel.web.core.state import AppState
from activelabel.web.core.touch import changed_project

OLD = "2020-01-01T00:00:00+00:00"


def make_client(tmp_path):
    """The whole application (middleware included), with its state."""
    state = AppState(Settings(workspace=tmp_path / "ws"))
    return TestClient(create_app(state=state), base_url="http://127.0.0.1"), state


def _age(state, project_id=1):
    """Set the project's ``updated`` to an old time, so any later change shows."""
    project = state.store.get(project_id)
    project.updated = OLD
    write_json(state.store._file(project_id), project.as_dict())


@pytest.mark.parametrize(
    ("method", "path", "expected"),
    [
        ("POST", "/api/projects/3/images", 3),
        ("PUT", "/api/projects/3/images/7/labels", 3),
        ("DELETE", "/api/projects/3/tasks/2", 3),
        ("POST", "/api/projects/3/runs", 3),
        ("GET", "/api/projects/3/images", None),
        ("DELETE", "/api/projects/3", None),
        ("POST", "/api/projects/3/training/plan", None),
        ("POST", "/api/projects/3/datasets/preview", None),
        ("PUT", "/api/projects/3/annotate/prefs", None),
        ("POST", "/api/projects/3/runs/1/cancel", None),
        ("POST", "/api/examples", None),
    ],
)
def test_which_requests_change_a_project(method, path, expected):
    assert changed_project(method, path) == expected


def test_importing_images_and_editing_labels_move_updated(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    client.patch("/api/projects/1", json={"classes": ["a"]})
    _age(state)
    r = upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    assert r.status_code == 200, r.text
    assert state.store.get(1).updated != OLD
    _age(state)
    image = client.get("/api/projects/1/images").json()["items"][0]
    path = f"/api/projects/1/images/{image['id']}/labels"
    revision = client.get(path).json()["revision"]
    saved = client.put(path, json={"labels": [{"label": "a"}], "revision": revision})
    assert saved.status_code == 200, saved.text
    assert state.store.get(1).updated != OLD


def test_a_failed_change_and_a_read_leave_updated_alone(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    _age(state)
    client.get("/api/projects/1/images")
    assert client.post("/api/projects/1/images/delete", json={"ids": "bad"}).status_code >= 400
    assert state.store.get(1).updated == OLD


def test_a_finished_job_moves_updated(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    _age(state)

    class Done:
        project_id = 1
        kind = "similarity"

    class Exported:
        project_id = 1
        kind = "project_export"

    state.scheduler.finished(Exported())
    assert state.store.get(1).updated == OLD, "an export only reads the project"
    state.scheduler.finished(Done())
    assert state.store.get(1).updated != OLD
