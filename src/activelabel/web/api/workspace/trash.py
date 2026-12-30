"""HTTP API of the trash of deleted projects (#1911, :mod:`activelabel.web.core.project_trash`).

``GET /api/trash`` lists the deleted projects with their size and the date they were deleted;
``POST /api/trash/{copy_id}/restore`` puts one back; ``DELETE /api/trash/{copy_id}`` deletes one for good
and ``DELETE /api/trash`` empties the trash. Deleting for good also removes the project's click-to-segment
embeddings and drops its FiftyOne dataset, in a job; a drop that
fails is tried again when the server starts (:func:`retry_pending_drops`).
"""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter

from activelabel.core.optional import FIFTYONE
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import pending_drops
from activelabel.jobs.jobs import Progress
from activelabel.training.inference import sam_click
from activelabel.web.core import project_trash
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, STATE, Body, project_files_free
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")

#: Kind of the job that deletes the FiftyOne dataset of a project deleted for good.
DROP_DATASET = "drop_dataset"


class RestoreProject(Body):
    """Body of POST /trash/{copy_id}/restore (optional)."""

    name: str | None = None  # a new name, for when another project took the project's name


class ConfirmDelete(Body):
    """Body of DELETE /trash and DELETE /trash/{copy_id}."""

    confirm: bool = False


@router.get("/trash", dependencies=[QUERY_ONLY_KNOWN])
def list_trash(sizes: bool = True, state: AppState = STATE) -> dict[str, Any]:
    """The deleted projects, the last deleted first.

    Args:
        sizes: Whether to add up the disk of each project (``false`` for a quick count: every size is 0).
        state: The shared state of the application.

    Returns:
        ``{projects: [{id, project_id, name, task, deleted_at, bytes}], bytes}``: ``bytes`` is the total.
    """
    copies = [item.as_dict() for item in project_trash.list_trash(state.store, sizes)]
    return {"projects": copies, "bytes": sum(item["bytes"] for item in copies)}


@router.post("/trash/{copy_id}/restore")
def restore_project(
    copy_id: str, body: RestoreProject | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Put a deleted project back under its own id and, by default, its own name.

    Args:
        copy_id: The copy in the trash.
        body: ``name``, to restore it under another name.
        state: The shared state of the application.

    Returns:
        ``{id, name}`` of the restored project.

    Raises:
        ApiError: 404 ``trash_copy_not_found``; 409 ``project_name_taken`` (another project has the name: send
            a new one) and the other name checks; 409 ``project_in_list``;
            409 ``project_file_in_use`` (another program keeps a file open: the copy stays in the trash).
    """
    item = project_trash.find_copy(state.store, copy_id)
    with state.idle(item.project_id), project_files_free():
        project = project_trash.restore(state.store, copy_id, body.name if body else None)
    return {"id": project.id, "name": project.name}


@router.delete("/trash/{copy_id}")
def delete_for_good(
    copy_id: str, body: ConfirmDelete | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Delete a project of the trash for good, with its FiftyOne dataset (needs ``{"confirm": true}``).

    Args:
        copy_id: The copy in the trash.
        body: The confirmation (without it, 400 ``confirm_required``).
        state: The shared state of the application.

    Returns:
        ``{deleted: project id}``.

    Raises:
        ApiError: 400 ``confirm_required``; 404 ``trash_copy_not_found``; 409 ``project_file_in_use`` (another
            program keeps a file open: the copy stays in the trash).
    """
    project_trash.find_copy(state.store, copy_id)  # 404 before 400: an unknown copy needs no confirmation
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm that the project is deleted for good.")
    return {"deleted": _delete_copy(state, copy_id)}


@router.delete("/trash")
def empty_trash(body: ConfirmDelete | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Delete every project of the trash for good (needs ``{"confirm": true}``).

    Args:
        body: The confirmation (without it, 400 ``confirm_required``).
        state: The shared state of the application.

    Returns:
        ``{deleted: [project ids]}``.

    Raises:
        ApiError: 400 ``confirm_required``; 409 ``project_file_in_use`` at the first copy that another program
            keeps open (the ones before it are deleted, it and the rest stay in the trash).
    """
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm that the trash is emptied.")
    deleted = []
    for item in project_trash.list_trash(state.store, sizes=False):
        try:
            deleted.append(_delete_copy(state, item.id))
        except project_trash.TrashCopyNotFound:  # another request restored or deleted it meanwhile
            continue
    return {"deleted": deleted}


def _delete_copy(state: AppState, copy_id: str) -> int:
    """Delete one copy for good with its click-to-segment embeddings; queue the drop of its FiftyOne dataset.

    Args:
        state: The shared state of the application.
        copy_id: The copy in the trash.

    Returns:
        The id the project had.
    """
    item = project_trash.find_copy(state.store, copy_id)
    with state.idle(item.project_id), project_files_free():  # one step against a restore of the same copy
        project_id, recorded = project_trash.delete_copy(state.store, copy_id)
    sam_click.forget_cache(state.settings.workspace, project_id)  # its click-to-segment embeddings
    if recorded and FIFTYONE:  # a project that never used FiftyOne has nothing there: do not start it
        pending_drops.add(state.settings.workspace, recorded, project_id)  # until the drop succeeds
        _submit_drop(state, project_id, recorded)
    return project_id


def _submit_drop(state: AppState, project_id: int, recorded: str) -> None:
    """Queue the job that drops the FiftyOne dataset of a project deleted for good.

    Args:
        state: The shared state of the application.
        project_id: The id the project had.
        recorded: Name of its FiftyOne dataset.
    """
    work = partial(
        drop_fiftyone_dataset, state.settings.workspace, state.store.dir(project_id), project_id, recorded
    )
    state.jobs.submit(project_id, DROP_DATASET, work)


def retry_pending_drops(state: AppState) -> int:
    """Queue again the drops a previous run could not finish (at start-up; FiftyOne is not loaded).

    Args:
        state: The shared state of the application.

    Returns:
        How many drops were queued.
    """
    if not FIFTYONE:
        return 0
    listed = pending_drops.pending(state.settings.workspace)
    for name, project_id in listed.items():
        _submit_drop(state, project_id, name)
    return len(listed)


def drop_fiftyone_dataset(
    workspace: Path, project_dir: Path, project_id: int, recorded: str, progress: Progress
) -> dict[str, Any]:
    """Delete the recorded FiftyOne dataset of a project deleted for good (body of the ``drop_dataset`` job).

    It runs in the job queue (starting FiftyOne can take seconds), so it is listed with the other jobs. The
    dataset leaves the list of :mod:`~activelabel.fiftyone_bridge.pending_drops` only once it is dropped:
    when the drop fails the job fails (the Activity says why) and the next start of the server tries again.

    Args:
        workspace: The workspace folder (where the list of drops to do is).
        project_dir: Folder the project had.
        project_id: Id of the project.
        recorded: Name of the FiftyOne dataset recorded for the project.
        progress: Progress of the job.

    Returns:
        ``{dataset_deleted}``: whether a dataset was deleted (False when it was already gone).
    """
    progress.update(message="Deleting the FiftyOne dataset")
    deleted = bridge_datasets.delete_dataset(project_dir, project_id, recorded)
    pending_drops.done(workspace, recorded)
    return {"dataset_deleted": deleted}
