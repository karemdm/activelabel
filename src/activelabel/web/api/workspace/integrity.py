"""HTTP API of the integrity check of a project (#847): the read-only report and its three repairs."""

from __future__ import annotations

from functools import partial
from typing import Any

from fastapi import APIRouter

from activelabel.datasets.store import DatasetStore
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.dataset_usage import versions_using_images
from activelabel.web.core.errors import ApiError
from activelabel.web.core.image_ops import delete_image_files
from activelabel.web.core.state import AppState
from activelabel.workspace.integrity import (
    check_project,
    missing_file_ids,
    rebuild_thumbnails,
    remove_orphan_files,
)

router = APIRouter(prefix="/api")


class ConfirmBody(Body):
    """Body of POST /projects/{id}/integrity/remove-orphan-files."""

    confirm: bool = False


class RemoveMissing(Body):
    """Body of POST /projects/{id}/integrity/remove-missing."""

    confirm: bool = False
    delete_versions: bool = False


@router.get("/projects/{project_id}/integrity")
def project_integrity(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Check what the records of a project point to; nothing is changed.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The report of :func:`activelabel.workspace.integrity.check_project` as a dict.
    """
    state.manifest(project_id)  # 404 for an unknown project
    return check_project(state.store.dir(project_id)).as_dict()


@router.post("/projects/{project_id}/integrity/remove-missing")
def remove_missing(project_id: int, body: RemoveMissing, state: AppState = STATE) -> dict[str, Any]:
    """Remove from the project the images whose file is gone, with their annotations. Needs ``confirm: true``.

    The same rule as deleting a task (#875): refused with 409 ``missing_used_by_versions`` while a dataset
    version holds any of those images; ``delete_versions: true`` deletes those versions too. A version used by
    a queued or running run is refused with 409 ``dataset_in_use``.

    Args:
        project_id: Id of the project.
        body: The confirmation, and ``delete_versions`` to delete the versions that use the images.
        state: The shared state of the application.

    Returns:
        ``{deleted, versions}``: how many images were removed and the numbers of the versions deleted.

    Raises:
        ApiError: 400 ``confirm_required``; 409 ``missing_used_by_versions``, ``dataset_in_use`` or ``busy``.
    """
    state.manifest(project_id)  # 404 for an unknown project
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Removing images cannot be undone: confirm it first.")
    with state.idle(project_id, training=True):
        project_dir = state.store.dir(project_id)
        ids = missing_file_ids(project_dir)
        used = versions_using_images(state, project_id, set(ids))
        if used["versions"] and not body.delete_versions:
            raise ApiError(
                409,
                "missing_used_by_versions",
                f"Data split version(s) {', '.join(f'v{n}' for n in used['versions'])} use "
                f"{used['images']} of these images: removing them would break those versions. Remove them "
                "together with the versions to go on.",
                versions=used["versions"],
                images=used["images"],
                details=used["details"],
                runs=used["runs"],
                models=used["models"],
            )
        if used["active_runs"]:
            raise ApiError(
                409,
                "dataset_in_use",
                "Training runs use these versions and have not finished: cancel them first.",
                runs=used["active_runs"],
            )
        datasets = DatasetStore(project_dir)
        for number in used["versions"]:
            datasets.delete(number)
        return {"deleted": delete_image_files(state, project_id, ids), "versions": used["versions"]}


@router.post("/projects/{project_id}/integrity/remove-orphan-files")
def remove_stray_files(project_id: int, body: ConfirmBody, state: AppState = STATE) -> dict[str, int]:
    """Delete the files of ``images/`` that no image of the project points to. Needs ``confirm: true``.

    Args:
        project_id: Id of the project.
        body: The confirmation.
        state: The shared state of the application.

    Returns:
        ``{removed, bytes, left}``: files deleted, the disk freed, and files another program still holds open.

    Raises:
        ApiError: 400 ``confirm_required``; 409 ``busy`` while a job or a training of the project runs.
    """
    state.manifest(project_id)  # 404 for an unknown project
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Removing files cannot be undone: confirm it first.")
    with state.idle(project_id, training=True):
        return remove_orphan_files(state.store.dir(project_id))


@router.post("/projects/{project_id}/integrity/thumbnails")
def rebuild_project_thumbnails(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Delete the stray thumbnails and make the missing ones, as a light job (it touches only the cache).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The queued job, or the one already queued or running; its result is ``{removed, made, failed}``.
    """
    state.manifest(project_id)  # 404 for an unknown project
    job = partial(rebuild_thumbnails, state.store.dir(project_id))
    return state.jobs.submit_once(project_id, "rebuild_thumbnails", job).as_dict()
