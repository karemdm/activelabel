"""Image endpoints: upload, import, files, exclude, keep one frame in N, restore, delete.

See docs/DESIGN.md; the list of images is in image_list.
"""

from __future__ import annotations

import mimetypes
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from fastapi.responses import FileResponse
from pydantic import Field

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.images.folder_listing import list_folders
from activelabel.images.ingest import check_folder, ingest_folder, thumbnail
from activelabel.images.manifest import ImageRecord, Manifest, active_among
from activelabel.images.video_clips import THIN_REASON
from activelabel.images.video_thin import EVERY_MAX, EVERY_MIN, thin_frames
from activelabel.jobs.jobs import Progress
from activelabel.web.api.data.image_tags import router as tags_router
from activelabel.web.api.data.images_export import router as export_router
from activelabel.web.api.data.saved_filters import router as views_router
from activelabel.web.core.annotation_check import keep_uploaded_annotations
from activelabel.web.core.api_common import ID_LIST_MAX, STATE, UPLOADS, Body
from activelabel.web.core.dataset_usage import versions_using_images
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.fiftyone_follow import follow_images
from activelabel.web.core.image_ops import delete_image_files, ingest_uploads
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import MAX_NAME, TaskStore, check_job_size, clean_name

mimetypes.add_type("image/webp", ".webp")  # a system without the type would serve the original as binary
router = APIRouter(prefix="/api")
router.include_router(tags_router)
router.include_router(views_router)
router.include_router(export_router)


class FolderImport(Body):
    """Body of POST /projects/{id}/images/folder."""

    path: str
    name: str = ""
    job_size: int | None = None


class ImageIds(Body):
    """Body of the exclude / restore / delete calls."""

    ids: list[str] = Field(max_length=ID_LIST_MAX)
    reason: str = Field("", max_length=500)
    confirm: bool = False


class KeepOneIn(Body):
    """Body of POST /projects/{id}/images/keep-one-in: the selected images, N, and whether to exclude them."""

    ids: list[str] = Field(max_length=ID_LIST_MAX)
    every: int = Field(ge=EVERY_MIN, le=EVERY_MAX)
    apply: bool = False


# -- images -------------------------------------------------------------------
@router.post("/projects/{project_id}/images")
def upload_images(project_id: int, files: UPLOADS, state: AppState = STATE) -> dict[str, Any]:
    """Add uploaded images and .zip archives as a new task (the interface sends them in chunks).

    Args:
        project_id: Id of the project.
        files: The uploaded files.
        state: The shared state of the application.

    Returns:
        The ingest report; when annotation files came along, ``annotations_token`` is the token of the copy
        kept for step 2 (null when they could not be used).
    """
    manifest = state.manifest(project_id)
    tasks = TaskStore(state.store.dir(project_id))
    with tasks.locked():  # ingest and registration are atomic
        tasks.ensure()  # migrate before the new images exist, so they do not end up in "Task 1"
        report, added = ingest_uploads(manifest, files)
        if added:
            task = tasks.create(images=added)
            report["task"] = task.id
    if report["other_files_count"]:  # annotation files came with the images: step 2 opens with their report
        report["annotations_token"] = keep_uploaded_annotations(state, project_id, files)
    return report


def _import_folder_job(
    manifest: Manifest,
    tasks: TaskStore,
    folder: Path,
    root: Path | None,
    name: str | None,
    job_size: int | None,
    progress: Progress,
) -> dict[str, Any]:
    """Body of the ``import_folder`` job: ingest the folder and put its images in a task of its name.

    Args:
        manifest: The image manifest of the project.
        tasks: The task store of the project.
        folder: The folder to import (already checked).
        root: The import root the folder must be inside of (``None`` when not restricted).
        name: The name of the task (checked); None names it after the folder.
        job_size: Images per job (checked); None for a single job.
        progress: Where the job reports its progress.

    Returns:
        The ingest report, plus ``task`` (the new task id) when any image was added.
    """
    with tasks.locked():
        tasks.ensure()
        ingested = ingest_folder(manifest, folder, root, progress)
        result = ingested.as_dict()
        if ingested.ids:
            task_name = name or folder.name.strip()[:MAX_NAME] or None
            result["task"] = tasks.create(name=task_name, job_size=job_size, images=ingested.ids).id
        return result


@router.get("/import-folders")
def import_folders(path: str = "", state: AppState = STATE) -> dict[str, Any]:
    """The sub-folders of a folder inside the import root, for the "Browse" of importing a folder by path.

    Args:
        path: The folder to list; empty for the import root.
        state: The shared state of the application.

    Returns:
        ``{enabled: false, ...}`` when ``ACTIVELABEL_IMPORT_ROOT`` is not set;
        otherwise the root, the folder listed, its parent (None at the root) and its folders. A path outside
        the root (``..`` or a link that leaves it) is refused with HTTP 400.
    """
    try:
        return list_folders(Path(path).expanduser() if path.strip() else None, state.settings.import_root)
    except ValueError as exc:
        raise bad_request(exc) from exc


@router.post("/projects/{project_id}/images/folder")
def import_folder(project_id: int, body: FolderImport, state: AppState = STATE) -> dict[str, Any]:
    """Import a folder of this machine (only inside ACTIVELABEL_IMPORT_ROOT) as a new task, as a job.

    A folder that is off limits or missing is refused at once (HTTP 400). Asking again for a folder
    whose import has not finished (a double click, two tabs) returns the same job instead of queuing another.

    The task is named ``body.name`` (the folder's name when empty) and split into jobs of ``body.job_size``
    images (one job when empty); both are checked before anything is queued.

    Args:
        project_id: Id of the project.
        body: The folder to import, and optionally the name and the images per job of the task.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.
    """
    manifest = state.manifest(project_id)
    root = state.settings.import_root
    try:
        folder = check_folder(Path(body.path).expanduser(), root)  # refused now, not later inside the job
    except ValueError as exc:
        raise bad_request(exc) from exc
    tasks = TaskStore(state.store.dir(project_id))
    try:
        size = check_job_size(body.job_size)
        name = clean_name(body.name) if body.name.strip() else None
        if name:
            tasks.check_name_free(name)  # before any image is read
    except ValueError as exc:
        raise bad_request(exc) from exc
    job = partial(_import_folder_job, manifest, tasks, folder, root, name, size)
    return state.jobs.submit_once(project_id, "import_folder", job, {"folder": str(folder)}).as_dict()


def _record(state: AppState, project_id: int, image_id: str) -> tuple[Any, ImageRecord]:
    """The manifest and the record of an image, or HTTP 404.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_id: Id of the image.

    Returns:
        ``(manifest, record)`` of the image.
    """
    manifest = state.manifest(project_id)
    try:
        return manifest, manifest.get(image_id)
    except KeyError:
        raise ApiError(404, "image_not_found", "This image is not in the project.") from None


def _file_missing(record: ImageRecord) -> ApiError:
    """The HTTP 404 of an image whose original file is no longer on disk.

    Args:
        record: The image.

    Returns:
        ``ApiError`` 404 ``image_file_missing`` naming the image.
    """
    return ApiError(
        404, "image_file_missing", "The file of this image is missing from the project.", name=record.name
    )


def _original(manifest: Manifest, record: ImageRecord) -> Path:
    """Path of the original file of an image, checked to exist.

    Args:
        manifest: Images of the project.
        record: The image.

    Returns:
        The path of the original file.

    Raises:
        ApiError: 404 ``image_file_missing`` when the file is gone (deleted or moved outside the app), or
            when the stored path points outside the project folder (#1657).
    """
    path = manifest.stored_file(record)
    if path is None or not path.is_file():
        raise _file_missing(record)
    return path


@router.get("/projects/{project_id}/images/{image_id}/thumb")
def image_thumb(project_id: int, image_id: str, state: AppState = STATE) -> FileResponse:
    """Thumbnail (JPEG, made on first request).

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        state: The shared state of the application.

    Returns:
        The thumbnail as a JPEG file response.

    Raises:
        ApiError: 404 ``image_not_found`` or ``image_file_missing``; 422 ``image_file_unreadable`` when the
            original cannot be decoded.
    """
    manifest, record = _record(state, project_id, image_id)
    _original(manifest, record)
    try:
        path = thumbnail(manifest, record)
    except FileNotFoundError:
        raise _file_missing(record) from None
    except OSError:
        raise ApiError(
            422, "image_file_unreadable", "The file of this image cannot be read.", name=record.name
        ) from None
    return FileResponse(path, headers={"Cache-Control": "max-age=86400"})


@router.get("/projects/{project_id}/images/{image_id}/file")
def image_file(project_id: int, image_id: str, state: AppState = STATE) -> FileResponse:
    """The original file.

    Args:
        project_id: Id of the project.
        image_id: Id of the image.
        state: The shared state of the application.

    Returns:
        The original file.

    Raises:
        ApiError: 404 ``image_not_found`` or ``image_file_missing``.
    """
    manifest, record = _record(state, project_id, image_id)
    return FileResponse(_original(manifest, record), filename=Path(record.name).name)


@router.post("/projects/{project_id}/images/exclude")
def exclude_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, Any]:
    """Leave images out of the project (reversible).

    Args:
        project_id: Id of the project.
        body: The image ids and the reason.
        state: The shared state of the application.

    Returns:
        ``{changed, ids}``: how many images changed and their ids (what an undo restores).
    """
    manifest = state.manifest(project_id)
    now = active_among(manifest, body.ids)
    changed = manifest.set_status(now, EXCLUDED, body.reason)
    follow_images(state, project_id)  # an open FiftyOne shows them excluded at once (#1828)
    return {"changed": changed, "ids": now}


@router.post("/projects/{project_id}/images/keep-one-in")
def keep_one_in(project_id: int, body: KeepOneIn, state: AppState = STATE) -> dict[str, Any]:
    """Keep one frame in N of each video among the selected images and exclude (or only count) the others.

    The frames of a video are taken in the order of their frame numbers; the first is kept, then one in every
    N. The others are excluded as the Exclude action does (reason ``video_thin``): they keep their task, file
    and labels, the Excluded filter lists them and ``POST .../images/restore`` brings them back. Images that
    are not frames of a video, and excluded ones, are left as they are.

    Args:
        project_id: Id of the project.
        body: The ids, ``every`` (N, 2 to 100) and ``apply`` (false: only count).
        state: The shared state of the application.

    Returns:
        ``{videos, frames, kept, left_out, changed, ids}``: the videos and the active frames of videos among
        the selected images, how many stay and how many are (or would be) excluded, and the images excluded
        now (none when only counting).
    """
    manifest = state.manifest(project_id)
    thinning = thin_frames({r.id: r for r in manifest.active()}, body.ids, body.every)
    changed, done = 0, []
    if body.apply and thinning.left_out:
        done = thinning.left_out
        changed = manifest.set_status(done, EXCLUDED, THIN_REASON)
        follow_images(state, project_id)  # an open FiftyOne shows them excluded at once (#1828)
    return {
        "videos": thinning.videos,
        "frames": thinning.frames,
        "kept": len(thinning.kept),
        "left_out": len(thinning.left_out),
        "changed": changed,
        "ids": done,
    }


@router.post("/projects/{project_id}/images/restore")
def restore_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, int]:
    """Bring excluded images back.

    Args:
        project_id: Id of the project.
        body: The image ids.
        state: The shared state of the application.

    Returns:
        ``{changed}``: how many images changed.
    """
    changed = state.manifest(project_id).set_status(body.ids, ACTIVE)
    follow_images(state, project_id)
    return {"changed": changed}


@router.post("/projects/{project_id}/images/delete-impact")
def delete_impact(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, Any]:
    """What deleting these images for good does to the split versions, asked before the confirmation.

    Args:
        project_id: Id of the project.
        body: The image ids.
        state: The shared state of the application.

    Returns:
        ``{versions, details, images, runs, models}``: the versions that hold some of the images, each with
        how many (``details``), how many distinct images are held, the finished runs and the saved models
        trained on those versions (the runs cannot be repeated, the models keep working).
    """
    state.manifest(project_id)  # 404 for an unknown project
    used = versions_using_images(state, project_id, set(body.ids))
    return {key: used[key] for key in ("versions", "details", "images", "runs", "models")}


@router.post("/projects/{project_id}/images/delete")
def delete_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, int]:
    """Delete images and their files for good (also their annotations and thumbnails).

    Args:
        project_id: Id of the project.
        body: The image ids and the confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted}``: how many images were deleted.
    """
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Deleting cannot be undone: confirm it first.")
    if not body.ids:  # an empty list deletes nothing, never the whole project (#4530)
        state.manifest(project_id)  # 404 for an unknown project
        return {"deleted": 0}
    return {"deleted": delete_image_files(state, project_id, body.ids)}
