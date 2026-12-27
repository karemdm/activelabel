"""HTTP API of the disk a project takes and the cleanup of its runs (#892, docs/TRAINING.md, *Storage*)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query

from activelabel.training import storage
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.export_jobs import project_zips, remove_project_zips, zips_size
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
MAX_DAYS = 3650


class RemoveCheckpoints(Body):
    """Body of POST /projects/{id}/storage/remove-checkpoints."""

    confirm: bool = False
    resume_points: bool = False


class DeleteOldRuns(Body):
    """Body of POST /projects/{id}/storage/delete-old-runs."""

    days: int
    confirm: bool = False


@router.get("/projects/{project_id}/storage")
def project_storage(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The bytes the project takes on disk, by category.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{total, categories, checkpoints, export_zips: {files, bytes}, trash}``: ``categories``
        has images, datasets, runs (without the checkpoints), checkpoints, models (without their exports),
        exports (of the models), downloads (the zips of the project's own exports still downloadable, #1828,
        #2193), backups, analyses and other; ``checkpoints`` is ``{runs, bytes}`` of what "remove the
        checkpoints" frees (the finished runs) and ``{resume_runs, resume_bytes}`` of the resume points of the
        failed and canceled runs, which stay unless asked;
        ``export_zips`` is what "remove the export zips" frees; ``trash`` is the disk of the deleted projects
        in the workspace's trash (it belongs to no project, and is not in ``total``; ``GET /api/trash``).
    """
    state.project(project_id)
    folder = state.store.dir(project_id)
    categories = storage.usage(folder)
    categories["downloads"] = zips_size(state, project_id)
    return {
        "total": sum(categories.values()),
        "categories": categories,
        "checkpoints": storage.checkpoints(folder),
        "export_zips": {"files": len(project_zips(state, project_id)), "bytes": categories["downloads"]},
        "trash": storage.trash_size(state.store.root),
    }


@router.get("/projects/{project_id}/storage/old-runs")
def old_runs(
    project_id: int, days: int = Query(ge=1, le=MAX_DAYS), state: AppState = STATE
) -> dict[str, Any]:
    """The runs that "delete the runs older than N days" would delete, and the disk it frees.

    Args:
        project_id: Id of the project.
        days: The age, in days.
        state: The shared state of the application.

    Returns:
        ``{runs: [{number, bytes}], bytes}``; the runs that are queued, running or saved as a model are not
        in it.
    """
    state.project(project_id)
    runs = storage.old_runs(state.store.dir(project_id), days)
    return {"runs": runs, "bytes": sum(r["bytes"] for r in runs)}


@router.post("/projects/{project_id}/storage/remove-checkpoints")
def remove_checkpoints(project_id: int, body: RemoveCheckpoints, state: AppState = STATE) -> dict[str, int]:
    """Delete the checkpoint of the ended runs that were not saved (they keep their ``best.pt``).

    Needs ``confirm``.

    The checkpoint of a run that failed or was canceled is the only way to resume it, so it stays unless
    ``resume_points`` is true (#3113).

    Args:
        project_id: Id of the project.
        body: ``{"confirm": true, "resume_points": false}``.
        state: The shared state of the application.

    Returns:
        ``{runs, bytes}``: how many runs lost it and the disk freed.

    Raises:
        ApiError: 400 ``confirm_required`` without the confirmation.
    """
    state.project(project_id)
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Confirm the removal of these checkpoints.")
    return storage.remove_checkpoints(state.store.dir(project_id), body.resume_points)


@router.post("/projects/{project_id}/storage/remove-export-zips")
def remove_export_zips(project_id: int, state: AppState = STATE) -> dict[str, int]:
    """Delete the zips of the project's exports that are still in the workspace's exports folder.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{files, bytes}``: how many zips were removed and the disk freed.
    """
    state.project(project_id)
    return remove_project_zips(state, project_id)


@router.post("/projects/{project_id}/storage/delete-old-runs")
def delete_old_runs(project_id: int, body: DeleteOldRuns, state: AppState = STATE) -> dict[str, Any]:
    """Delete the ended runs that were not saved as a model and are older than ``days`` (needs ``confirm``).

    Args:
        project_id: Id of the project.
        body: ``{"days": N, "confirm": true}``.
        state: The shared state of the application.

    Returns:
        ``{deleted: [numbers], bytes}``.

    Raises:
        ApiError: 400 ``confirm_required`` without the confirmation, 400 ``invalid_days`` for a number outside
            1 to :data:`MAX_DAYS`.
    """
    state.project(project_id)
    if not 1 <= body.days <= MAX_DAYS:
        raise ApiError(400, "invalid_days", f"Days go from 1 to {MAX_DAYS}.", max=MAX_DAYS)
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Confirm the deletion of these runs.")
    return storage.delete_old_runs(state.store.dir(project_id), body.days)
