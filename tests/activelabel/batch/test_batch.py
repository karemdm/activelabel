"""Tests of the batch commands (``activelabel.batch``): the client, ``import`` and the exit codes."""

import json
import zipfile

import pytest
from api_client import create_project, make_client, upload
from sample_images import make_image

from activelabel import cli
from activelabel.batch import client as batch_client
from activelabel.batch.client import BatchClient, BatchError
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task


@pytest.fixture
def served(tmp_path, monkeypatch):
    """A project with a folder of images to import, and the batch client reaching the app of the test."""
    root = tmp_path / "root"
    for i in range(3):
        make_image(root / "set" / f"{i}.png", seed=i)
    http, state = make_client(tmp_path, import_root=root)
    create_project(http, "Flowers", "classification")
    monkeypatch.setattr(batch_client, "POLL_SECONDS", 0.05)
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(http)))
    return root / "set", http


def test_a_project_is_found_by_its_number_or_its_exact_name(served):
    _, http = served
    create_project(http, "Roses")
    client = BatchClient(http)
    assert (
        client.project_id("1") == 1 and client.project_id("Roses") == 2 and client.project_id("Flowers") == 1
    )
    with pytest.raises(BatchError, match="no project 'Tulips'"):
        client.project_id("Tulips")


def test_import_queues_the_folder_waits_and_prints_the_result(served, capsys):
    folder, http = served
    assert cli.main(["import", "1", str(folder)]) == 0
    out, err = capsys.readouterr()
    assert '"added": 3' in out
    assert "done" in err
    assert http.get("/api/projects/1/images").json()["total"] == 3


def test_import_prints_json_and_can_stop_after_queueing(served, capsys):
    folder, _ = served
    assert cli.main(["import", "Flowers", str(folder), "--json", "--no-wait"]) == 0
    job = json.loads(capsys.readouterr().out)
    assert job["kind"] == "import_folder" and job["project_id"] == 1


def test_a_folder_the_server_refuses_is_said_with_exit_code_2(served, tmp_path, capsys):
    _, _ = served
    assert cli.main(["import", "1", str(tmp_path)]) == 2
    assert "activelabel: POST /projects/1/images/folder: 400" in capsys.readouterr().err


def test_a_server_that_cannot_be_reached_is_said_with_exit_code_2(capsys, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_SERVER_URL", raising=False)
    assert cli.main(["import", "1", "x", "--server", "http://127.0.0.1:9"]) == 2
    assert "cannot reach the server at http://127.0.0.1:9" in capsys.readouterr().err


def test_the_server_address_comes_from_the_option_then_the_environment(monkeypatch):
    monkeypatch.setenv("ACTIVELABEL_SERVER_URL", "http://example:1/")
    assert batch_client.server_url(None) == "http://example:1"
    assert batch_client.server_url("http://other:2/") == "http://other:2"
    monkeypatch.delenv("ACTIVELABEL_SERVER_URL")
    assert batch_client.server_url(None) == batch_client.DEFAULT_SERVER


def test_a_job_that_fails_gives_exit_code_1_and_its_error(served, monkeypatch, capsys):
    folder, http = served
    failed = {"id": "x", "status": "failed", "error": "disk full", "result": {}, "total": 0, "done": 0}
    monkeypatch.setattr(BatchClient, "wait", lambda self, job_id, say=None, poll=None: failed)
    assert cli.main(["import", "1", str(folder)]) == 1
    assert "disk full" in capsys.readouterr().err


@pytest.fixture
def versioned(tmp_path, monkeypatch):
    """A project with 12 images and the dataset version 1, reached by the batch client."""
    http, state = make_client(tmp_path)
    create_project(http, "Flowers", "classification", ("rose",))
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(12)]
    assert upload(http, 1, paths).status_code == 200
    labels = {r.id: [Label("rose")] for r in state.manifest(1).all()}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["rose"], labels, {}))
    assert http.post("/api/projects/1/datasets", json={"seed": 1}).status_code == 200
    monkeypatch.setattr(batch_client, "POLL_SECONDS", 0.05)
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(http)))
    return http


def test_export_saves_the_zip_of_the_version(versioned, tmp_path, capsys):
    target = tmp_path / "out.zip"
    assert cli.main(["export", "Flowers", "latest", "--format", "yolo", "-o", str(target)]) == 0
    assert "saved" in capsys.readouterr().err
    with zipfile.ZipFile(target) as zipped:
        assert zipped.namelist()


def test_export_labels_only_names_the_file_as_the_server_does(versioned, tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    assert cli.main(["export", "1", "1", "--format", "yolo", "--labels-only", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["params"] == {"number": 1, "format": "yolo", "images": False}
    assert (tmp_path / "Flowers-v1-yolo.zip").exists()


def test_export_without_a_version_or_with_a_bad_one_is_said(tmp_path, monkeypatch, capsys):
    http, _ = make_client(tmp_path)
    create_project(http, "Flowers", "classification")
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(http)))
    assert cli.main(["export", "1", "latest", "--format", "yolo"]) == 2
    assert "project 1 has no dataset version" in capsys.readouterr().err
    assert cli.main(["export", "1", "newest", "--format", "yolo"]) == 2
    assert "'latest'" in capsys.readouterr().err
