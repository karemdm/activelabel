"""Contract of ``train`` and ``preannotate`` with the real app (#3734): the routes and answers they read.

The app of the test runs the fake training and prediction workers, so a run ends in seconds; a change of a
route or of the shape of a run breaks these tests, not only the hand-written answers of ``test_commands``.
"""

import argparse
import json

import pytest
from batch_fakes import AppTransport, FakeTransport, answer, connect_to_app
from fastapi.testclient import TestClient
from training_fakes import FAKE_PREDICT, finished, saved_model_project, wait_for

from activelabel import cli
from activelabel.batch import client as batch_client
from activelabel.batch import commands
from activelabel.batch.client import BatchClient
from activelabel.core.config import Settings
from activelabel.i18n import translate
from activelabel.labels.model import load_annotations, save_annotations
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.runs.store import RunStore
from activelabel.web.core.app import create_app

TOKEN = "fixed-test-token-0001"
REMOTE = "http://192.168.0.5:8090"


@pytest.fixture
def trained(tmp_path, monkeypatch):
    """A project ``P`` with the saved model 1, two images without labels, and the CLI talking to its app."""
    client, state, runner = saved_model_project(tmp_path)
    (tmp_path / "predict.py").write_text(FAKE_PREDICT)
    annotations = load_annotations(state.store.dir(1))
    for image_id in sorted(annotations.images)[:2]:
        del annotations.images[image_id]
    save_annotations(state.store.dir(1), annotations)
    monkeypatch.setattr(batch_client, "POLL_SECONDS", 0.05)
    monkeypatch.setattr(BatchClient, "connect", connect_to_app(client))
    yield state
    runner.shutdown()


def test_train_queues_a_run_on_the_real_app_and_follows_its_epochs_to_the_end(trained, capsys):
    assert cli.main(["train", "P", "latest", "--model", "resnet18", "--param", "epochs=2"]) == 0
    out, err = capsys.readouterr()
    assert out.startswith("#2 done") and "2/2" in err
    store = RunStore(trained.store.dir(1))
    config = store.config(2)
    assert (store.get(2)["status"], config.dataset, config.params["epochs"]) == ("done", 1, 2)


def test_train_with_json_and_no_wait_prints_the_queued_run(trained, capsys):
    assert (
        cli.main(["train", "P", "1", "--model", "resnet18", "--param", "epochs=1", "--json", "--no-wait"])
        == 0
    )
    run = json.loads(capsys.readouterr().out)
    assert run["number"] == 2 and run["status"] in ("queued", "running")
    wait_for(finished(RunStore(trained.store.dir(1)), 2))


def test_train_on_a_version_that_does_not_exist_is_said_in_the_language_of_the_settings(
    trained, monkeypatch, capsys
):
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    assert cli.main(["train", "P", "9", "--model", "resnet18", "--json"]) == 2
    error = json.loads(capsys.readouterr().err)["error"]
    assert error["code"] and error["detail"] == translate(f"error.{error['code']}", "pt", **error["params"])
    assert len(RunStore(trained.store.dir(1)).list()) == 1  # only the run of the saved model


def test_preannotate_queues_a_run_on_the_real_app_and_reads_it_to_the_end(trained, capsys):
    assert cli.main(["preannotate", "P", "--model", "1", "--json"]) == 0
    run = json.loads(capsys.readouterr().out)
    assert (run["number"], run["status"], run["done"], run["total"]) == (1, "done", 2, 2)
    assert PreannotationStore(trained.store.dir(1)).get(1)["status"] == "done"


def test_preannotate_with_no_wait_leaves_the_run_queued_or_going(trained, capsys):
    assert cli.main(["preannotate", "P", "--model", "1", "--no-wait"]) == 0
    assert capsys.readouterr().out.startswith("#1 ")
    store = PreannotationStore(trained.store.dir(1))
    wait_for(lambda: store.get(1)["status"] in ("done", "failed", "cancelled"))


def _remote_transport(app, base_url, token=None):
    """The transport of :meth:`BatchClient.connect`, as a test client of ``app`` on another machine."""
    cookies = {batch_client.TOKEN_COOKIE: token} if token else None
    return AppTransport(TestClient(app, base_url=base_url, cookies=cookies))


def test_a_server_on_the_network_takes_the_token_and_refuses_a_call_without_it(tmp_path, monkeypatch, capsys):
    app = create_app(Settings(workspace=tmp_path / "ws", allowed_hosts=("192.168.0.5",)), access_token=TOKEN)
    monkeypatch.setattr(
        batch_client, "UrllibTransport", lambda url, token=None: _remote_transport(app, url, token)
    )
    monkeypatch.delenv("ACTIVELABEL_TOKEN", raising=False)
    assert BatchClient.connect(REMOTE, TOKEN).call("GET", "/projects?brief=true") == []
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    assert cli.main(["export", "1", "latest", "--format", "yolo", "--server", REMOTE]) == 2
    assert capsys.readouterr().err == f"activelabel: {translate('error.token_required', 'pt')}\n"


def test_a_parameter_takes_json_values_and_keeps_any_other_text():
    assert commands._param("epochs=5") == ("epochs", 5)
    assert commands._param("name=text") == ("name", "text")
    assert commands._param("tags=[1, 2]") == ("tags", [1, 2])
    with pytest.raises(argparse.ArgumentTypeError):
        commands._param("=x")


REAL_CALL = BatchClient.call


def _drop_reads(self, method, path, body=None):
    """``BatchClient.call`` that fails every read of a run as unreachable and passes the rest on.

    Args:
        self: The client.
        method: HTTP method.
        path: Request path.
        body: Optional JSON body.

    Returns:
        What the real call returns, for anything but a read of a run.

    Raises:
        BatchError: For a ``GET`` of a run.
    """
    if method == "GET" and "/runs/" in path:
        raise batch_client.BatchError(batch_client.UNREACHABLE, "down", url=REMOTE, reason="down")
    return REAL_CALL(self, method, path, body)


def test_the_network_dropping_for_good_while_train_waits_ends_with_the_work_going_on(
    trained, monkeypatch, capsys
):
    monkeypatch.setattr(BatchClient, "call", _drop_reads)
    assert cli.main(["train", "P", "1", "--model", "resnet18", "--param", "epochs=1"]) == 2
    assert "the work goes on there" in capsys.readouterr().err
    assert wait_for(finished(RunStore(trained.store.dir(1)), 2))["status"] == "done"


def test_a_reply_that_is_not_json_is_said_with_its_status(monkeypatch, capsys):
    http = FakeTransport(lambda request: answer(502, text="bad"))
    monkeypatch.setattr(BatchClient, "connect", classmethod(lambda cls, url, token=None: cls(http)))
    assert cli.main(["train", "1", "1", "--model", "resnet18"]) == 2
    assert "GET /projects?brief=true: 502 bad" in capsys.readouterr().err
