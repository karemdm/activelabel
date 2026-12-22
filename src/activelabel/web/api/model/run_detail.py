"""HTTP API of one training run: detail, log, labels, children, deletion, reproduction, resume, cancel."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse, Response

from activelabel.core.storage import now
from activelabel.training.environment.processes import RunnerError
from activelabel.training.models.store import WEIGHTS, ModelStore
from activelabel.training.runs.spec import check_resume
from activelabel.training.runs.store import QUEUED, RUNNING, RunBusy, RunNotFound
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
    try:
        folder = store.require(number)
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None
    count = max(1, min(int(lines), 2000))
    return {"lines": tail_lines(folder / "log.txt", count)}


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
    try:
        path = store.require(number) / "log.txt"
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None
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
    try:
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
            "results": store.results(number),
            "model_number": saved.get(number),
            "has_weights": (store.path(number) / WEIGHTS).exists(),
        }
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None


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
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None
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
            raise RunNotFound(child)
        return {
            **entry,
            "config": store.child_config(number, child).to_dict(),
            "metrics": store.metrics(number, child),
            "results": store.results(number, child),
        }
    except RunNotFound:
        raise ApiError(404, "child_not_found", "This training does not exist.") from None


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
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the deletion of this run.")
    try:
        if store.get(number)["status"] == QUEUED:  # also leave the queue of the runner
            state.runner.cancel(project_id, number)
        store.delete(number)
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None
    except RunBusy:
        raise ApiError(409, "run_running", "This run is running: cancel it before deleting.") from None
    except OSError:  # a file still in use (Windows): the run was left whole
        raise ApiError(
            409, "run_file_in_use", "A file of this run is in use: try again in a moment."
        ) from None
    return {"deleted": True}


@router.post("/projects/{project_id}/runs/{number}/resume")
def resume_run(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Queue a failed or cancelled run again: it goes on from its last checkpoint (same number, same folder).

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
            check_resume(state.store.dir(project_id), store, number)
            run = store.get(number)
        except RunNotFound:
            raise ApiError(404, "run_not_found", "This run does not exist.") from None
        except (OSError, ValueError):
            raise ApiError(
                409, "run_config_damaged", "The configuration of this run is missing or damaged."
            ) from None
        except RunnerError as error:
            status = 400 if error.code == "resume_composite" else 409
            raise ApiError(status, error.code or "run_not_resumable", str(error)) from None
        resumes = [*(run.get("resumes") or []), {"at": now(), "from_epoch": run.get("checkpoint_epoch")}]
        store.update(
            number,
            status=QUEUED,
            resume=True,
            resumes=resumes,
            error="",
            error_code="",
            error_params={},
            finished=None,
            phase="",
        )
        start_run(state, project_id, number)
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
    try:
        if store.get(number)["status"] not in (QUEUED, RUNNING):
            raise ApiError(409, "run_not_active", "Only a queued or running run can be cancelled.")
        state.runner.cancel(project_id, number)
        return run_summary(store, store.get(number))
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None
