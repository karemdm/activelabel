"""Activity endpoints: the jobs of a project and one job (see docs/DESIGN.md)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from activelabel.jobs.jobs import Job
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")
JOB_GONE = "This activity no longer exists (the list of finished jobs was cleared or the server restarted)."


# -- jobs -----------------------------------------------------------------------
@router.get("/projects/{project_id}/jobs")
def project_jobs(project_id: int, state: AppState = STATE) -> list[dict[str, Any]]:
    """Running and recent jobs of a project, newest first.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The jobs of the project, newest first.
    """
    state.project(project_id)
    return [j.as_dict() for j in state.jobs.list(project_id)]


@router.delete("/projects/{project_id}/jobs")
def clear_jobs(project_id: int, state: AppState = STATE) -> dict[str, int]:
    """Remove the finished jobs of a project from the list (running ones stay).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{removed}``: how many finished jobs were removed from the list.
    """
    state.project(project_id)
    return {"removed": state.jobs.clear(project_id)}


@router.get("/jobs/{job_id}")
def get_job(job_id: str, state: AppState = STATE) -> dict[str, Any]:
    """One job, of any project (including imports, which belong to project 0).

    Args:
        job_id: Id of the job.
        state: The shared state of the application.

    Returns:
        The job.
    """
    try:
        return state.jobs.get(job_id).as_dict()
    except KeyError:
        raise ApiError(404, "activity_not_found", JOB_GONE) from None


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a waiting or running job of any kind (the one cancel route of the interface; #810).

    Args:
        job_id: Id of the job.
        state: The shared state of the application.

    Returns:
        The job after the request.

    Raises:
        ApiError: 404 ``activity_not_found`` for an unknown id.
    """
    try:
        job: Job = state.cancel_job(job_id)
    except KeyError:
        raise ApiError(404, "activity_not_found", JOB_GONE) from None
    return job.as_dict()
