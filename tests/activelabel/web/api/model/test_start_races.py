"""#1607: starting a training run, an export or a pre-annotation against a delete of the same project.

The start holds the project's admission lock (``AppState.starting``) like the delete does (``AppState.idle``),
so one of them wins and the other waits: a delete that comes second is refused with 409, and a start that
comes second finds the project gone (404) and queues nothing.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

import pytest
from api_client import make_client
from fastapi.testclient import TestClient
from races import Announces, PausesHere, start, start_at_lock
from training_api_cases import BODY, RUNS, training_project

from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.web.api.model import preannotate as preannotate_api
from activelabel.web.core.state import AppState

Send = Callable[[], Any]


class FakeModels:
    """A model store that has model 1."""

    def __init__(self, project_dir: Path) -> None:
        pass

    def get(self, number: int) -> dict:
        return {"number": number, "model": "resnet18", "task_kind": "classification"}


def _training(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, AppState, Send, str]:
    client, state = training_project(tmp_path)
    return client, state, lambda: client.post(RUNS, json=BODY), "enqueue"


def _export(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, AppState, Send, str]:
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    return (
        client,
        state,
        lambda: client.post("/api/projects/1/models/1/export", json={"format": "onnx"}),
        "enqueue_export",
    )


def _preannotation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, AppState, Send, str]:
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    model = {"number": 1, "missing": False, "supported": True, "label": "ResNet"}
    monkeypatch.setattr(preannotate_api, "ModelStore", FakeModels)
    monkeypatch.setattr(preannotate_api, "_models", lambda state, project_id: [model])
    monkeypatch.setattr(
        preannotate_api.preannotate, "targets", lambda project_dir, task, scope, job=None, images=None: ["x"]
    )
    monkeypatch.setattr(TrainingEnvironment, "gpu_count", lambda self: 1)
    monkeypatch.setattr(TrainingEnvironment, "mps_hint", staticmethod(lambda: False))
    return (
        client,
        state,
        lambda: client.post("/api/projects/1/preannotations", json={"task": 1, "model": 1}),
        "enqueue_preannotation",
    )


STARTS = [_training, _export, _preannotation]


def _delete(client: TestClient) -> Send:
    return lambda: client.request("DELETE", "/api/projects/1", json={"confirm_name": "P"})


def _queue_and_wait(state: Any, inside: Any, go_on: Any, release: Any, *args: Any, **kwargs: Any) -> Any:
    """A start, inside its lock, before its job exists: it waits, then queues a heavy job."""
    inside.set()
    go_on.wait(5)
    state.runner.enqueue_tool(1, "heavy", lambda progress: release.wait(5) and {})
    return {"number": 1}  # what an export answers; the other starts ignore it


@pytest.mark.parametrize("setup", STARTS)
def test_a_delete_that_comes_second_is_refused_while_the_start_holds_the_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, setup: Callable[..., Any]
) -> None:
    client, state, send, method = setup(tmp_path, monkeypatch)
    inside, go_on, release, errors, answers = threading.Event(), threading.Event(), threading.Event(), [], []

    monkeypatch.setattr(state.runner, method, partial(_queue_and_wait, state, inside, go_on, release))
    starting = start(lambda: answers.append(("start", send())), errors)
    assert inside.wait(5)
    at_lock = threading.Event()
    monkeypatch.setattr(state.jobs, "admission", Announces(state.jobs.admission, at_lock))
    deleting = start_at_lock(lambda: answers.append(("delete", _delete(client)())), errors, at_lock)
    go_on.set()
    starting.join(5)
    deleting.join(5)
    release.set()
    by_name = dict(answers)
    assert not errors
    assert by_name["delete"].status_code == 409 and by_name["delete"].json()["code"] == "busy_training"
    assert state.store.dir(1).exists()


@pytest.mark.parametrize("setup", STARTS)
def test_a_start_that_comes_second_finds_the_project_gone_and_queues_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, setup: Callable[..., Any]
) -> None:
    client, state, send, _ = setup(tmp_path, monkeypatch)
    deleting_now, go_on, errors, answers = threading.Event(), threading.Event(), [], []

    # the delete stops after its check, before it deletes
    monkeypatch.setattr(state, "busy", PausesHere(deleting_now, go_on))
    delete = start(lambda: answers.append(("delete", _delete(client)())), errors)
    assert deleting_now.wait(5)
    at_lock = threading.Event()
    monkeypatch.setattr(state.jobs, "admission", Announces(state.jobs.admission, at_lock))
    starting = start_at_lock(lambda: answers.append(("start", send())), errors, at_lock)
    go_on.set()
    delete.join(5)
    starting.join(5)
    by_name = dict(answers)
    assert not errors
    assert by_name["delete"].status_code == 200
    assert (by_name["start"].status_code, by_name["start"].json()["code"]) == (404, "project_not_found")
    assert not state.store.dir(1).exists() and not state.runner.has_active(1)
