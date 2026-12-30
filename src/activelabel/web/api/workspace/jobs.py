"""Activity endpoints: the jobs of a project and one job (see docs/DESIGN.md)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from activelabel.jobs.jobs import Job
from activelabel.web.api.workspace.history import event_of
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError
from activelabel.web.core.export_jobs import download_url
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")
JOB_GONE = "This activity no longer exists (it is older than the history keeps)."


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
    """One job, of any project (including imports, which belong to project 0) and of any kind.

    Runs, maps and other heavy work of the training runner count, and so do the jobs that ended before a
    restart (kept in the history of the workspace) and the finished trainings and data versions
    of the projects.

    Args:
        job_id: Id of the job.
        state: The shared state of the application.

    Returns:
        The job, with ``download``: where the zip of a finished export can be downloaded again ('' for other
        jobs and once the zip was removed).

    Raises:
        ApiError: 404 ``activity_not_found`` when no job has this id (it left the history).
    """
    job = state.find_job(job_id)
    if job is None:
        # a finished training or version is in the list of activities, not in the queue (#3271)
        saved = event_of(state, job_id)
        if saved is None:
            raise ApiError(404, "activity_not_found", JOB_GONE)
        return {**saved, "finished": saved["when"], "created": saved["started"], "download": ""}
    return {**job, "download": download_url(state.settings.workspace, job)}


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


@router.post("/jobs/{job_id}/pause")
def pause_job(job_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Pause a running training or pre-annotation from the Activity (#3435); it can be resumed later.

    Args:
        job_id: Id of the job.
        state: The shared state of the application.

    Returns:
        The job after the request (``cancelled`` with ``params.paused`` once its process stopped).

    Raises:
        ApiError: 404 ``activity_not_found`` for an unknown id; 409 ``job_not_pausable`` for a job of
            another kind.
    """
    job = state.runner.tool_job(job_id)
    if job is None:
        raise ApiError(404, "activity_not_found", JOB_GONE)
    number = int(job.params.get("number", 0))
    if job.kind == "training":
        state.runner.pause(job.project_id, number)
    elif job.kind == "preannotate":
        state.runner.pause_preannotation(job.project_id, number)
    else:
        raise ApiError(409, "job_not_pausable", "Only a training or a pre-annotation can be paused.")
    return job.as_dict()
