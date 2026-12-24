"""#1912: a write of the project's files and a job start never interleave.

A class rename checks that the project is idle and rewrites the files inside the project's admission lock
(``AppState.idle``); a training run or a curation tool started meanwhile waits for it (``AppState.starting``),
and a write that comes while a job is queued is refused with 409.
"""

from __future__ import annotations

import threading
from functools import partial
from pathlib import Path
from typing import Any

import pytest
from races import start
from training_api_cases import BODY, RUNS, training_project

from activelabel.curation.uniqueness import job as uniqueness_job
from activelabel.web.api.workspace import projects as projects_api

RENAME = "/api/projects/1/classes/rename"
#: how long the rename, stopped inside its lock, gives a start to get through (it never should)
WAIT = 1.5


def _rename_when_started(
    renaming: threading.Event,
    started: threading.Event,
    order: list[str],
    real: Any,
    *args: Any,
    **kwargs: Any,
) -> Any:
    """The rename, stopped inside its lock until a start got through or :data:`WAIT`, then done."""
    renaming.set()
    started.wait(WAIT)
    order.append("rename")
    return real(*args, **kwargs)


def _rename_waits(monkeypatch: pytest.MonkeyPatch) -> tuple[threading.Event, threading.Event, list[str]]:
    """Make the rename stop after its check, before it writes, until a start got through or :data:`WAIT`.

    Args:
        monkeypatch: pytest's monkeypatch.

    Returns:
        ``(renaming, started, order)``: set when the rename is inside its lock, set by the start when it
        queues its job, and the order in which the rename and the start did their work.
    """
    renaming, started, order = threading.Event(), threading.Event(), []
    waits = partial(_rename_when_started, renaming, started, order, projects_api.rename_project_classes)
    monkeypatch.setattr(projects_api, "rename_project_classes", waits)
    return renaming, started, order


def test_a_training_run_started_during_a_rename_waits_for_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, state = training_project(tmp_path)
    renaming, started, order = _rename_waits(monkeypatch)
    real_enqueue = state.runner.enqueue
    monkeypatch.setattr(
        state.runner, "enqueue", lambda *a: order.append("start") or started.set() or real_enqueue(*a)
    )
    errors: list[BaseException] = []
    answers: dict[str, Any] = {}
    rename = start(lambda: answers.update(rename=client.post(RENAME, json={"old": "a", "new": "c"})), errors)
    assert renaming.wait(5)
    run = start(lambda: answers.update(run=client.post(RUNS, json=BODY)), errors)
    rename.join(10)
    run.join(10)
    assert not errors
    assert answers["rename"].status_code == 200 and answers["run"].status_code == 200
    assert order == ["rename", "start"]


def test_a_curation_tool_started_during_a_rename_waits_for_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _ = training_project(tmp_path)
    renaming, started, order = _rename_waits(monkeypatch)
    monkeypatch.setattr(
        uniqueness_job, "start", lambda *a: order.append("start") or started.set() or {"status": "queued"}
    )
    errors: list[BaseException] = []
    rename = start(lambda: client.post(RENAME, json={"old": "a", "new": "c"}), errors)
    assert renaming.wait(5)
    tool = start(lambda: client.post("/api/projects/1/curation/uniqueness"), errors)
    rename.join(10)
    tool.join(10)
    assert not errors and order == ["rename", "start"]


def test_a_rename_is_refused_while_a_job_of_the_project_is_queued(tmp_path: Path) -> None:
    client, state = training_project(tmp_path)
    release = threading.Event()
    state.jobs.submit_if_idle(1, "sync_plan", lambda progress: release.wait(5) and {})
    answer = client.post(RENAME, json={"old": "a", "new": "c"})
    release.set()
    assert (answer.status_code, answer.json()["code"]) == (409, "busy")
    assert state.project(1).classes == ["a", "b"]
