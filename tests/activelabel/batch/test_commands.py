"""Tests of the batch commands (``activelabel.batch``): the client, ``import`` and the exit codes."""

import argparse
import io
import json
import zipfile
from functools import partial

import pytest
from api_client import create_project, make_client, upload
from batch_fakes import FakeRequest, FakeTransport, answer, connect_to_app
from sample_images import make_image

from activelabel import cli
from activelabel.batch import client as batch_client
from activelabel.batch import commands
from activelabel.batch.client import BatchClient, Reply
from activelabel.i18n import translate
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
    monkeypatch.setattr(BatchClient, "connect", connect_to_app(http))
    return root / "set", http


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
    assert "activelabel: The folder must be inside the import folder (" in capsys.readouterr().err


def test_a_refusal_is_said_in_the_language_of_the_settings_as_the_screens_say_it(
    served, tmp_path, monkeypatch, capsys
):
    """#3751: the code of the server's answer is translated, not its English text."""
    folder, _ = served
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    assert cli.main(["import", "1", str(tmp_path)]) == 2
    root = str(folder.parent)
    assert (
        capsys.readouterr().err
        == f"activelabel: {translate('error.import_folder_outside_root', 'pt', root=root)}\n"
    )
    assert cli.main(["import", "Tulipas", str(folder)]) == 2
    assert capsys.readouterr().err == "activelabel: Nenhum projeto se chama Tulipas.\n"


def test_with_json_a_refusal_gives_its_code_and_values(served, tmp_path, capsys):
    folder, _ = served
    assert cli.main(["import", "1", str(tmp_path), "--json"]) == 2
    error = json.loads(capsys.readouterr().err)["error"]
    assert error["code"] == "import_folder_outside_root" and error["params"] == {"root": str(folder.parent)}
    assert error["detail"].startswith("The folder must be inside")


def test_a_server_that_cannot_be_reached_is_said_with_exit_code_2(capsys, monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_SERVER_URL", raising=False)
    assert cli.main(["import", "1", "x", "--server", "http://127.0.0.1:9"]) == 2
    assert "Cannot reach the ActiveLabel server at http://127.0.0.1:9: " in capsys.readouterr().err


def test_a_job_that_fails_gives_exit_code_1_and_its_error(served, monkeypatch, capsys):
    folder, http = served
    failed = {"id": "x", "status": "failed", "error": "disk full", "result": {}, "total": 0, "done": 0}
    monkeypatch.setattr(BatchClient, "wait", lambda self, job_id, say=None, poll=None: failed)
    assert cli.main(["import", "1", str(folder)]) == 1
    assert "disk full" in capsys.readouterr().err


def test_a_job_that_fails_with_a_code_is_said_in_the_language_of_the_settings(served, monkeypatch, capsys):
    folder, _ = served
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    failed = {
        "id": "x",
        "status": "failed",
        "error": "stopped",
        "error_code": "server_restarted",
        "error_params": {},
    }
    monkeypatch.setattr(BatchClient, "wait", lambda self, job_id, say=None, poll=None: failed)
    assert cli.main(["import", "1", str(folder)]) == 1
    assert capsys.readouterr().err.endswith(f"{translate('error.server_restarted', 'pt')}\n")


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
    monkeypatch.setattr(BatchClient, "connect", connect_to_app(http))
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


def test_export_refuses_a_file_name_the_server_sends_as_a_path(versioned, tmp_path, monkeypatch, capsys):
    cwd = tmp_path / "cwd"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    original = BatchClient.wait
    monkeypatch.setattr(
        BatchClient,
        "wait",
        lambda self, job_id: original(self, job_id) | {"result": {"filename": "../OUTSIDE.zip"}},
    )
    assert cli.main(["export", "1", "1", "--format", "yolo"]) == 2
    assert "not a plain file name" in capsys.readouterr().err
    assert not (tmp_path / "OUTSIDE.zip").exists()


def test_export_does_not_replace_a_file_without_force(versioned, tmp_path, capsys):
    target = tmp_path / "out.zip"
    target.write_bytes(b"mine")
    assert cli.main(["export", "1", "1", "--format", "yolo", "-o", str(target)]) == 2
    assert "--force" in capsys.readouterr().err and target.read_bytes() == b"mine"
    assert cli.main(["export", "1", "1", "--format", "yolo", "-o", str(target), "--force"]) == 0
    assert target.read_bytes() != b"mine"


def test_export_with_an_existing_output_is_refused_before_any_job_is_queued(versioned, tmp_path, monkeypatch):
    target = tmp_path / "out.zip"
    target.write_bytes(b"mine")
    posted = []
    real = BatchClient.call
    monkeypatch.setattr(
        BatchClient,
        "call",
        lambda self, method, path, body=None: posted.append(path) or real(self, method, path, body),
    )
    assert cli.main(["export", "1", "1", "--format", "yolo", "-o", str(target)]) == 2
    assert posted == [] and target.read_bytes() == b"mine"
    assert cli.main(["export", "1", "1", "--format", "yolo", "-o", str(target), "--no-wait"]) == 0
    assert any(path.endswith("/export") for path in posted)


def test_export_without_a_version_or_with_a_bad_one_is_said(tmp_path, monkeypatch, capsys):
    http, _ = make_client(tmp_path)
    create_project(http, "Flowers", "classification")
    monkeypatch.setattr(BatchClient, "connect", connect_to_app(http))
    assert cli.main(["export", "1", "latest", "--format", "yolo"]) == 2
    assert "Project 1 has no dataset version." in capsys.readouterr().err
    assert cli.main(["export", "1", "newest", "--format", "yolo"]) == 2
    assert "a number or latest, not newest" in capsys.readouterr().err


class _RunsApi:
    """A fake server: one project, a pre-annotation to take and the run in its next state on each read."""

    def __init__(self, runs):
        self.seen: list[tuple[str, str, dict]] = []
        self.states = iter(runs)

    def __call__(self, request: FakeRequest) -> Reply:
        self.seen.append((request.method, request.path, request.body or {}))
        if request.route == "/api/projects":
            return answer(200, [{"id": 4, "name": "Flowers"}])
        if request.method == "POST":
            return answer(200, {"number": 7, "status": "queued", "done": 0, "total": 0})
        if request.route == "/api/projects/4/preannotations/7":
            return answer(200, {"number": 7, **next(self.states)})
        return answer(404, {"detail": "not found", "code": "not_found", "params": {}})


class _TrainApi:
    """A fake server: one project with a dataset version, a training run in its next state on each read."""

    def __init__(self, reads):
        self.seen: list[tuple[str, str, dict]] = []
        self.reads = iter(reads)

    def __call__(self, request: FakeRequest) -> Reply:
        self.seen.append((request.method, request.route, request.body or {}))
        if request.route == "/api/projects":
            return answer(200, [{"id": 4, "name": "Flowers"}])
        if request.route == "/api/projects/4/datasets":
            return answer(200, {"versions": [{"version": 3}], "total": 3})
        if request.method == "POST":
            return answer(200, {"number": 9, "status": "queued"})
        return answer(200, {"number": 9, **next(self.reads)})


def fake_server(monkeypatch, runs):
    """Point the batch client at a :class:`_RunsApi`; returns the calls it saw."""
    api = _RunsApi(runs)
    http = FakeTransport(api)
    monkeypatch.setattr(batch_client, "POLL_SECONDS", 0)
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(http)))
    return api.seen


def test_preannotate_queues_the_run_and_follows_it_to_the_end(monkeypatch, capsys):
    seen = fake_server(
        monkeypatch, [{"status": "running", "done": 3, "total": 9}, {"status": "done", "done": 9, "total": 9}]
    )
    assert cli.main(["preannotate", "Flowers", "--model", "2", "--task", "1", "--confidence", "0.4"]) == 0
    post = next(call for call in seen if call[0] == "POST")
    assert post[1] == "/api/projects/4/preannotations"
    assert post[2] == {
        "model": 2,
        "task": 1,
        "scope": "unlabeled",
        "device": "auto",
        "options": {"confidence": 0.4},
    }
    out, err = capsys.readouterr()
    assert "#7 done" in out and "running 3/9" in err and "done 9/9" in err


def test_preannotate_reads_its_own_run_and_not_the_list_of_runs(monkeypatch, capsys):
    """#3759: one read of its run each time, as import and export read their job."""
    seen = fake_server(monkeypatch, [{"status": "running", "done": 1, "total": 2}, {"status": "done"}])
    assert cli.main(["preannotate", "4", "--model", "2"]) == 0
    assert [path for method, path, _ in seen if method == "GET"][1:] == [
        "/api/projects/4/preannotations/7"
    ] * 2


def _next_read(reads, request: FakeRequest) -> Reply:
    """Answer ``request`` with the next item of ``reads``: raise it when it is an error, else reply with it.

    Args:
        reads: Iterator of replies (dicts) and errors.
        request: The request being answered.

    Returns:
        A 200 reply carrying the next item.
    """
    item = next(reads)
    if isinstance(item, Exception):
        raise item
    return answer(200, item)


def test_a_short_drop_of_the_network_while_waiting_does_not_end_the_command(monkeypatch):
    reads = iter([OSError("down"), OSError("down"), {"status": "done", "done": 2, "total": 2}])
    client = BatchClient(FakeTransport(partial(_next_read, reads)))
    assert client.wait("/jobs/x", poll=0)["status"] == "done"


def _down(request: FakeRequest) -> Reply:
    """A server that is gone: every request fails with a network error.

    Args:
        request: The request being answered.

    Raises:
        OSError: Always.
    """
    raise OSError("down")


def test_a_server_lost_for_good_while_waiting_says_the_work_goes_on(monkeypatch, capsys):
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    client = BatchClient(FakeTransport(_down))
    monkeypatch.setattr(batch_client, "POLL_SECONDS", 0)
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: client))
    monkeypatch.setattr(BatchClient, "project_id", lambda self, reference: 4)
    monkeypatch.setattr(BatchClient, "call", _queued_then(BatchClient.call))
    assert cli.main(["preannotate", "4", "--model", "2"]) == 2
    assert "o trabalho continua lá" in capsys.readouterr().err


def _queued_then(call):
    """``BatchClient.call`` that answers the POST of a run and passes every other call on."""
    return lambda self, method, path, body=None: (
        {"number": 7, "status": "queued"} if method == "POST" else call(self, method, path, body)
    )


def test_a_preannotation_that_fails_gives_exit_code_1(monkeypatch, capsys):
    fake_server(monkeypatch, [{"status": "failed", "done": 1, "total": 9, "error": "no weights"}])
    assert cli.main(["preannotate", "4", "--model", "2"]) == 1
    assert "no weights" in capsys.readouterr().err


def test_preannotate_can_stop_after_queueing(monkeypatch, capsys):
    seen = fake_server(monkeypatch, [])
    assert cli.main(["preannotate", "4", "--model", "2", "--no-wait", "--scope", "unreviewed"]) == 0
    assert [call[0] for call in seen if call[0] == "POST"] == ["POST"] and "queued" in capsys.readouterr().out


def test_train_queues_a_run_with_the_chosen_parameters_and_follows_it(monkeypatch, capsys):
    api = _TrainApi(
        [{"status": "running", "epoch": 2, "epochs": 5}, {"status": "done", "epoch": 5, "epochs": 5}]
    )
    seen = api.seen
    http = FakeTransport(api)
    monkeypatch.setattr(batch_client, "POLL_SECONDS", 0)
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(http)))
    args = ["train", "Flowers", "latest", "--model", "resnet18", "--param", "epochs=5", "--param", "lr=0.01"]
    assert cli.main([*args, "--start", "finetune"]) == 0
    post = next(call for call in seen if call[0] == "POST")
    assert post[1] == "/api/projects/4/runs"
    expected = {"dataset": 3, "model": "resnet18", "start": "finetune", "params": {"epochs": 5, "lr": 0.01}}
    assert post[2] == {**expected, "device": "auto"}
    out, err = capsys.readouterr()
    assert "#9 done" in out and "running 2/5" in err


def test_a_parameter_without_a_value_is_refused_by_the_parser(capsys):
    with pytest.raises(SystemExit):
        cli.main(["train", "1", "1", "--model", "resnet18", "--param", "epochs"])
    assert "write name=value" in capsys.readouterr().err


def test_token_comes_from_a_file_or_the_standard_input_and_the_flag_warns(tmp_path, monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(
        BatchClient, "connect", classmethod(lambda cls, url, token=None: seen.append(token) or cls(None))
    )
    file = tmp_path / "token.txt"
    file.write_text("FAKE-FILE-TOKEN\n", "utf-8")
    base = argparse.Namespace(server=None, token=None, token_file=str(file))
    commands.open_client(base)
    base.token_file = "-"
    monkeypatch.setattr("sys.stdin", io.StringIO("FAKE-STDIN-TOKEN\n"))
    commands.open_client(base)
    assert seen == ["FAKE-FILE-TOKEN", "FAKE-STDIN-TOKEN"] and capsys.readouterr().err == ""
    commands.open_client(argparse.Namespace(server=None, token="FAKE-ARG-TOKEN", token_file=None))
    assert seen[-1] == "FAKE-ARG-TOKEN" and "process list" in capsys.readouterr().err
    with pytest.raises(batch_client.BatchError, match="token file"):
        commands.open_client(argparse.Namespace(server=None, token=None, token_file=str(tmp_path / "none")))


def test_a_token_sent_over_http_beyond_this_computer_warns(monkeypatch, capsys):
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(None)))
    token = "FAKE-ENV-TOKEN"
    monkeypatch.setenv("ACTIVELABEL_TOKEN", token)
    for server, warns in (
        ("http://10.0.0.5:8090", True),
        ("https://10.0.0.5:8090", False),
        ("http://127.0.0.1:8090", False),
    ):
        commands.open_client(argparse.Namespace(server=server, token=None, token_file=None))
        assert ("unencrypted" in capsys.readouterr().err) is warns, server
