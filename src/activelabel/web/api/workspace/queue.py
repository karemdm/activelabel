"""HTTP API of the global work queue (see docs/DESIGN.md, "Work queue")."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import Field

from activelabel.core.storage import DamagedFile
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import ProjectNotFound

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
JOB_GONE = "This activity no longer exists (it already finished or the server restarted)."
NOT_WAITING = "This activity is not waiting in the queue any more."

#: The most activities one call cancels (a queue of hundreds of runs goes in one or two calls).
MAX_CANCEL = 1000


class MoveJob(Body):
    """Body of ``POST /queue/{job_id}/move``."""

    position: int = Field(ge=1, description="The new place in the lane of the job, counted from 1.")


class CancelWaiting(Body):
    """Body of ``POST /queue/cancel``."""

    ids: list[str] = Field(min_length=1, max_length=MAX_CANCEL, description="The activities to cancel.")


def _snapshot(state: AppState, project_id: int | None = None) -> dict[str, Any]:
    """The queue with the name of the project of each item.

    Args:
        state: The shared state of the application.
        project_id: Only the jobs of this project; None for every project.

    Returns:
        The scheduler's snapshot; every item and interrupted entry also has ``project_name`` (empty for
        project 0, which is where the activities of no project belong, or for a deleted project).
    """
    snapshot = state.scheduler.snapshot(project_id)
    names: dict[int, str] = {}
    for line in (*snapshot["items"], *snapshot["interrupted"]):
        owner = int(line.get("project_id") or 0)
        if owner not in names:
            try:
                names[owner] = state.store.get(owner).name if owner else ""
            except (ProjectNotFound, DamagedFile):
                names[owner] = ""
        line["project_name"] = names[owner]
    return snapshot


@router.get("/queue")
def get_queue(project: int | None = Query(None), state: AppState = STATE) -> dict[str, Any]:
    """The work queue: limits, lanes, running and waiting jobs, and the jobs a restart interrupted.

    Args:
        project: Only the jobs of this project (the lanes still count every project); all when omitted.
        state: The shared state of the application.

    Returns:
        ``{limits, lanes, items, interrupted, ended}``, each item with ``project_name``.
    """
    return _snapshot(state, project)


@router.post("/queue/{job_id}/cancel")
def cancel_queued(job_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a waiting or running job of any project (as ``POST /jobs/{job_id}/cancel``); answers the queue.

    Args:
        job_id: Id of the job.
        state: The shared state of the application.

    Returns:
        The queue after the request (as :func:`get_queue` for every project).
    """
    try:
        state.cancel_job(job_id)
    except KeyError:
        raise ApiError(404, "activity_not_found", JOB_GONE) from None
    return _snapshot(state)


@router.post("/queue/{job_id}/move")
def move_queued(job_id: str, body: MoveJob, state: AppState = STATE) -> dict[str, Any]:
    """Change the place of a waiting job in its lane (the jobs of the other lanes keep theirs).

    Args:
        job_id: Id of the job.
        body: The new place.
        state: The shared state of the application.

    Returns:
        The queue after the request (as :func:`get_queue` for every project).

    Raises:
        ApiError: 404 ``activity_not_waiting`` when the job is not waiting (it started, ended or is unknown).
    """
    if state.scheduler.move(job_id, body.position) is None:
        raise ApiError(404, "activity_not_waiting", NOT_WAITING)
    return _snapshot(state)


@router.post("/queue/cancel")
def cancel_waiting(body: CancelWaiting, state: AppState = STATE) -> dict[str, Any]:
    """Cancel many waiting activities at once (a running one, or one that is gone, is left alone).

    Args:
        body: The ids of the activities.
        state: The shared state of the application.

    Returns:
        The queue after the request (as :func:`get_queue` for every project) with ``cancelled`` (how many were
        waiting and are cancelled) and ``skipped`` (the ids that were running, finished or unknown).
    """
    waiting = {item["id"] for item in state.scheduler.snapshot()["items"] if item["status"] == "queued"}
    ids = list(dict.fromkeys(body.ids))
    cancelled = 0
    for job_id in ids:
        if job_id not in waiting:
            continue
        try:
            state.cancel_job(job_id)
        except KeyError:
            continue  # it ended since the queue was read
        cancelled += 1
    return {**_snapshot(state), "cancelled": cancelled, "skipped": len(ids) - cancelled}
