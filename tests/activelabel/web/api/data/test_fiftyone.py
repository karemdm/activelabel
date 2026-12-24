"""Tests of the FiftyOne endpoints (``activelabel.web.api.data.fiftyone``)."""

from functools import partial

import pytest
from api_client import make_client, upload
from fastapi.testclient import TestClient
from pymongo.errors import ServerSelectionTimeoutError
from sample_images import make_image

from activelabel.core import optional
from activelabel.fiftyone_bridge import app, push
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.web.api.data import fiftyone as fiftyone_api


def _database_down(project_dir, project_id):
    raise ServerSelectionTimeoutError("127.0.0.1:27017: connection refused, Timeout: 30s")


def _assert_not_installed(response):
    assert response.status_code == 501, response.text
    body = response.json()
    assert body["code"] == "fiftyone_not_installed"
    assert body["params"] == {"install": optional.FIFTYONE_INSTALL}


class Recorder:
    """A stand-in for the progress handle of a job: keeps what it was told."""

    def __init__(self):
        self.calls = []

    def update(self, done=None, total=None, message=None):
        self.calls.append((done, total, message))

    def share(self, start, end, message=None):
        return lambda done, count: self.calls.append((start, end, message, done, count))


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def test_pull_exclusions_when_the_fiftyone_database_does_not_answer(tmp_path, monkeypatch):
    """#535: the server answered a bare "Internal Server Error" and the interface showed "HTTP 500"."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    monkeypatch.setattr(bridge_datasets, "existing_dataset", _database_down)
    quiet = TestClient(client.app, raise_server_exceptions=False)  # the server still logs the traceback
    answer = quiet.post("/api/projects/1/fiftyone/pull-exclusions")
    assert answer.status_code == 503
    assert answer.json()["code"] == "fiftyone_unavailable"


def test_open_fiftyone_and_pull_exclusions_answer_501_without_fiftyone(tmp_path, monkeypatch):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    monkeypatch.setattr(optional, "FIFTYONE", False)
    _assert_not_installed(client.post("/api/projects/1/fiftyone", json={}))
    _assert_not_installed(client.post("/api/projects/1/fiftyone/pull-exclusions"))


def _sync_noting_progress(seen, project, manifest, annotations, on_progress=None):
    """``sync_dataset`` that notes the progress callback it is given."""
    seen["on_progress"] = on_progress
    return "dataset"


def test_opening_fiftyone_reports_stages_up_to_the_whole_bar(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "p", "task": "detection", "classes": ["cat"]})
    seen: dict = {}
    monkeypatch.setattr(push, "sync_dataset", partial(_sync_noting_progress, seen))
    monkeypatch.setattr(app, "launch_app", lambda *args, **kwargs: "http://localhost:5183/datasets/x")
    progress = Recorder()
    project, manifest = state.project(1), state.manifest(1)
    result = fiftyone_api._open_fiftyone_job(
        project, manifest, state.store.dir(1), None, None, None, progress
    )
    assert result == {"url": "http://localhost:5183/datasets/x", "view": "", "step": "curation"}
    assert progress.calls[0] == (0, 100, "Preparing the FiftyOne dataset")
    assert [c for c in progress.calls if c[2] == "Opening the FiftyOne App"] == [
        (75, None, "Opening the FiftyOne App")
    ]
    assert progress.calls[-1] == (100, None, None)
    seen["on_progress"](5, 10)  # the dataset stage fills the first 70 of the 100
    assert progress.calls[-1] == (0, 70, "Preparing the FiftyOne dataset", 5, 10)


@pytest.mark.integration
def test_pull_exclusions_needs_dataset(tmp_path):
    client, _ = setup_project(tmp_path)
    response = client.post("/api/projects/1/fiftyone/pull-exclusions")
    assert response.status_code in (200, 400)
