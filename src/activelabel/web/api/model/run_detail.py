"""HTTP API of one training run: detail, log, labels, children, pairing, deletion, rerun, resume, cancel."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse, Response

from activelabel.core.constants import QUEUED, UNFINISHED
from activelabel.core.errors import NotFoundError
from activelabel.core.storage import RUN_LOG_FILE
from activelabel.training.environment.processes import RunnerError
from activelabel.training.models.store import WEIGHTS, ModelStore
from activelabel.training.runs.auto_resume import queue_resume
from activelabel.training.runs.compare_paired import compare_runs
from activelabel.training.runs.listing import is_stopped
from activelabel.training.runs.reading import with_intervals
from activelabel.training.runs.spec import check_resume
from activelabel.training.runs.store import ChildNotFound, RunBusy, RunNotFound
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state
from activelabel.web.core.training_runs import run_store, run_summary, start_run, with_queue_place

router = APIRouter(prefix="/api")
STATE = Depends(get_state)

#: Fields ``PATCH /projects/{id}/runs/{n}`` changes.
RUN_LABELS = ("name", "note", "tags")


class DeleteRun(Body):
    """Body of DELETE /projects/{id}/runs/{n}."""

    confirm: bool = False


@router.get("/projects/{project_id}/runs/{number}/log")
def run_log(project_id: int, number: int, lines: int = 200, state: AppState = STATE) -> dict[str, Any]:
    """The last ``lines`` lines of a run's log (1..2000).

    Args:
        project_id: Id of the project.
        number: Number of the run.
        lines: How many lines (1 to 2000).
        state: The shared state of the application.

    Returns:
        ``{lines}``: the end of the log.
    """
    store = run_store(state, project_id)
    folder = store.require(number)
    count = max(1, min(int(lines), 2000))
    return {"lines": tail_lines(folder / RUN_LOG_FILE, count)}


@router.get("/projects/{project_id}/runs/{number}/log.txt")
def download_log(project_id: int, number: int, state: AppState = STATE) -> Response:
    """The whole log of a run, as a text file to download.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        state: The shared state of the application.

    Returns:
        ``log.txt`` as an attachment named ``run-<number>-log.txt`` (an empty file when the run wrote none).
    """
    store = run_store(state, project_id)
    path = store.require(number) / RUN_LOG_FILE
    name = f"run-{number}-log.txt"
    if not path.exists():
        return Response(
            b"", media_type="text/plain", headers={"Content-Disposition": f'attachment; filename="{name}"'}
        )
    return FileResponse(path, media_type="text/plain; charset=utf-8", filename=name)


def tail_lines(path: Path, count: int, chunk: int = 64 * 1024) -> list[str]:
    """The last ``count`` lines of a text file, reading only its end.

    Args:
        path: The text file.
        count: How many lines.
        chunk: Bytes read per step from the end.

    Returns:
        The last lines (empty when the file does not exist).
    """
    if not path.exists():
        return []
    with path.open("rb") as handle:
        handle.seek(0, os.SEEK_END)
        end = position = handle.tell()
        data = b""
        while position > 0 and data.count(b"\n") <= count:
            position = max(0, position - chunk)
            handle.seek(position)
            data = handle.read(end - position)
    lines = data.decode("utf-8", errors="replace").splitlines()
    return lines[-count:] if position == 0 else lines[1:][-count:]  # the first piece may be cut


@router.get("/projects/{project_id}/runs/{number}")
def get_run(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Configuration, status, metrics per epoch and results of a run.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        state: The shared state of the application.

    Returns:
        The run with its configuration, metrics and results, and, as the list gives them, ``model_number``
        (``None`` if the run is not saved as a model) and ``has_weights``.
    """
    store = run_store(state, project_id)
    run = with_queue_place(store.get(number), state.runner.queue_positions(project_id))
    metrics = store.metrics(number)
    current = run.get("current")
    if not metrics and current:  # a grid or all-folds run shows the child that is training
        try:
            metrics = store.metrics(number, current)
        except RunNotFound:
            metrics = []
    summary = run_summary(store, run)
    saved = {m["run"]: m["number"] for m in ModelStore(state.store.dir(project_id)).list()}
    return {
        **summary,
        "config": None if "config_error" in summary else store.config(number).to_dict(),
        "metrics": metrics,
        "results": with_intervals(store.results(number)),  # every metric with its interval (#4235)
        "model_number": saved.get(number),
        "has_weights": (store.path(number) / WEIGHTS).exists(),
    }


@router.get("/projects/{project_id}/runs/{number}/paired/{other}")
def paired_runs(project_id: int, number: int, other: int, state: AppState = STATE) -> dict[str, Any]:
    """Run ``other`` against run ``number`` on the same test images: a paired bootstrap of the difference.

    Args:
        project_id: Id of the project.
        number: The run compared against (A).
        other: The run judged (B).
        state: The shared state of the application.

    Returns:
        See :func:`activelabel.training.runs.compare_paired.compare_runs`.
    """
    store = run_store(state, project_id)
    store.require(number)
    store.require(other)
    return compare_runs(store, number, other)


@router.patch("/projects/{project_id}/runs/{number}")
def describe_run(
    project_id: int, number: int, body: dict[str, Any], state: AppState = STATE
) -> dict[str, Any]:
    """Change the name, the note and the tags of a run (in any status; the fields not sent stay).

    Args:
        project_id: Id of the project.
        number: Number of the run.
        body: ``name`` (at most 80 characters), ``note`` (500) and ``tags`` (up to 10, 30 characters each).
        state: The shared state of the application.

    Returns:
        The run as the list shows it.
    """
    store = run_store(state, project_id)
    fields = {k: body[k] for k in RUN_LABELS if k in body}
    if not fields:
        raise ApiError(400, "run_labels_missing", "Send a name, a note or tags.")
    try:
        run = store.describe(number, **fields)
    except ValueError as error:
        raise bad_request(error) from None
    return run_summary(store, run)


@router.get("/projects/{project_id}/runs/{number}/children/{child}")
def get_child(project_id: int, number: int, child: str, state: AppState = STATE) -> dict[str, Any]:
    """One training of a grid or all-folds run: its status, configuration, metrics and results.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        child: Id of the child training.
        state: The shared state of the application.

    Returns:
        The child with its configuration, metrics and results.
    """
    store = run_store(state, project_id)
    try:
        entry = next((c for c in store.get(number).get("children") or [] if c.get("id") == child), None)
        if entry is None:
            raise ChildNotFound(child)
        return {
            **entry,
            "config": store.child_config(number, child).to_dict(),
            "metrics": store.metrics(number, child),
            "results": with_intervals(store.results(number, child)),
        }
    except ChildNotFound:
        raise
    except RunNotFound as exc:  # an unknown run, or a training whose folder is gone: both a missing training
        raise ChildNotFound(child) from exc


@router.delete("/projects/{project_id}/runs/stopped")
def delete_stopped_runs(
    project_id: int, body: DeleteRun | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Delete every canceled or failed run at once (#4106; needs ``{"confirm": true}``).

    Ported from Continuous Learning (``web/api/models/models_api.py`` ``delete_stopped``,
    ``ml/core/run_delete.py`` ``delete_stopped_runs``). A paused run stays: it can still go on. Registered
    before ``/runs/{number}``, which would read ``stopped`` as a number.

    Args:
        project_id: Id of the project.
        body: The confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted, left}``: the numbers of the runs deleted, and of those left whole because a file was in
        use or the run started again meanwhile.
    """
    store = run_store(state, project_id)
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the deletion of these runs.")
    deleted: list[int] = []
    left: list[int] = []
    for run in store.list():
        if not is_stopped(run):
            continue
        number = int(run["number"])
        try:
            with store.lock:  # read again: the run may have been resumed since the list was read
                if not is_stopped(store.get(number)):
                    raise RunBusy(number)
                store.delete(number)
            deleted.append(number)
        except (OSError, RunBusy, RunNotFound):  # a file in use (Windows), or the run changed meanwhile
            left.append(number)
    return {"deleted": deleted, "left": left}


@router.delete("/projects/{project_id}/runs/{number}")
def delete_run(
    project_id: int, number: int, body: DeleteRun | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Delete a run (needs ``{"confirm": true}``); a running run cannot be deleted.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        body: The confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted: true}``.
    """
    store = run_store(state, project_id)
    status = store.get(number)["status"]  # 404 before 400: an unknown run needs no confirmation
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the deletion of this run.")
    try:
        if status == QUEUED:  # also leave the queue of the runner
            state.runner.cancel(project_id, number)
        store.delete(number)
    except OSError:  # a file still in use (Windows): the run was left whole
        raise ApiError(
            409, "run_file_in_use", "A file of this run is in use: try again in a moment."
        ) from None
    return {"deleted": True}


@router.post("/projects/{project_id}/runs/{number}/resume")
def resume_run(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Queue a failed or canceled run again: it goes on from its last checkpoint (same number, same folder).

    Args:
        project_id: Id of the project.
        number: Number of the run.
        state: The shared state of the application.

    Returns:
        The run, queued, with ``resumes`` (``{at, from_epoch}`` per resume).
    """
    store = run_store(state, project_id)
    with state.starting(project_id):  # the check and the queueing are one step: a second click is refused
        try:
            spec = check_resume(state.store.dir(project_id), store, number)
        except (NotFoundError, RunnerError):
            raise  # an unknown run is 404, a run that cannot resume 409: the central handler answers
        except (OSError, ValueError):
            raise ApiError(
                409, "run_config_damaged", "The configuration of this run is missing or damaged."
            ) from None
        queue_resume(store, number, bool(spec["resume"]))  # a run paused before its first epoch starts again
        start_run(state, project_id, number)
    return run_summary(store, store.get(number))


@router.post("/projects/{project_id}/runs/{number}/pause")
def pause_run(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Pause a running run (#3435): it stops now, keeps its last checkpoint and can be resumed.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        state: The shared state of the application.

    Returns:
        The run (``cancelled`` with ``paused`` once its process stopped).

    Raises:
        RunNotFound: unknown run (404).
        RunConflict: ``run_not_pausable`` (409) for a run that is not running, or a grid or all-folds run.
    """
    store = run_store(state, project_id)
    state.runner.pause(project_id, number)
    return run_summary(store, store.get(number))


@router.post("/projects/{project_id}/runs/{number}/cancel")
def cancel_run(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a queued or running run.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        state: The shared state of the application.

    Returns:
        The run.

    Raises:
        ApiError: 404 ``run_not_found`` for an unknown run; 409 ``run_not_active`` for a run that is neither
            queued nor running (it is left as it is).
    """
    store = run_store(state, project_id)
    if store.get(number)["status"] not in UNFINISHED:
        raise ApiError(409, "run_not_active", "Only a queued or running run can be canceled.")
    state.runner.cancel(project_id, number)
    return run_summary(store, store.get(number))
