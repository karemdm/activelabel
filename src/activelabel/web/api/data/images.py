"""Image endpoints: upload, import, files, exclude, restore, delete (docs/DESIGN.md; the list: image_list)."""

from __future__ import annotations

import mimetypes
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from activelabel.images.ingest import check_folder, ingest_files, ingest_folder, thumbnail
from activelabel.images.manifest import ACTIVE, EXCLUDED, ImageRecord, Manifest
from activelabel.images.tags import forget_images
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import (
    annotations_lock,
    load_annotations,
    save_annotations,
)
from activelabel.web.api.data.annotations import keep_uploaded_annotations
from activelabel.web.core.api_common import STATE, UPLOADS
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import TaskStore

mimetypes.add_type("image/webp", ".webp")  # a system without the type would serve the original as binary
router = APIRouter(prefix="/api")


class FolderImport(BaseModel):
    """Body of POST /projects/{id}/images/folder."""

    path: str


class ImageIds(BaseModel):
    """Body of the exclude / restore / delete calls."""

    ids: list[str] = Field(max_length=100_000)
    reason: str = Field("", max_length=500)
    confirm: bool = False


# -- images -------------------------------------------------------------------
def ingest_uploads(manifest: Manifest, files: list[UploadFile]) -> tuple[dict[str, Any], list[str]]:
    """Store uploaded files with the ingest code; returns the report and the ids actually added, in order.

    Args:
        manifest: The image manifest of the project.
        files: The uploaded files.

    Returns:
        ``(report, ids)``: the ingest report and the ids actually added, in order.
    """
    report = ingest_files(manifest, [(f.filename or "image", f.file) for f in files])
    return report.as_dict(), report.ids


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
    manifest: Manifest, tasks: TaskStore, folder: Path, root: Path | None, progress: Progress
) -> dict[str, Any]:
    """Body of the ``import_folder`` job: ingest the folder and put its images in a new task.

    Args:
        manifest: The image manifest of the project.
        tasks: The task store of the project.
        folder: The folder to import (already checked).
        root: The import root the folder must be inside of (``None`` when not restricted).
        progress: Where the job reports its progress.

    Returns:
        The ingest report, plus ``task`` (the new task id) when any image was added.
    """
    with tasks.locked():
        tasks.ensure()
        ingested = ingest_folder(manifest, folder, root, progress)
        result = ingested.as_dict()
        if ingested.ids:
            result["task"] = tasks.create(images=ingested.ids).id
        return result


@router.post("/projects/{project_id}/images/folder")
def import_folder(project_id: int, body: FolderImport, state: AppState = STATE) -> dict[str, Any]:
    """Import a folder of this machine (only inside ACTIVELABEL_IMPORT_ROOT) as a new task, as a job.

    A folder that is off limits or missing is refused at once (HTTP 400).

    Args:
        project_id: Id of the project.
        body: The folder to import.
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
    job = partial(_import_folder_job, manifest, tasks, folder, root)
    return state.jobs.submit(project_id, "import_folder", job).as_dict()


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
        ApiError: 404 ``image_file_missing`` when the file is gone (deleted or moved outside the app).
    """
    path = manifest.file_path(record)
    if not path.is_file():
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
def exclude_images(project_id: int, body: ImageIds, state: AppState = STATE) -> dict[str, int]:
    """Leave images out of the project (reversible).

    Args:
        project_id: Id of the project.
        body: The image ids and the reason.
        state: The shared state of the application.

    Returns:
        ``{changed}``: how many images changed.
    """
    return {"changed": state.manifest(project_id).set_status(body.ids, EXCLUDED, body.reason)}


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
    return {"changed": state.manifest(project_id).set_status(body.ids, ACTIVE)}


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
    return {"deleted": delete_image_files(state, project_id, body.ids)}


def delete_image_files(state: AppState, project_id: int, ids: list[str]) -> int:
    """Delete images for good: files, thumbnails, annotations, tags and their place in a task.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        ids: The images to delete.

    Returns:
        How many images were deleted.
    """
    state.busy(project_id, training=True)
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    tasks = TaskStore(project_dir)
    with tasks.locked():
        tasks.load()  # migrate first, then take the images out
        known = manifest.load()
        ids = [i for i in dict.fromkeys(ids) if i in known]  # only this project's images reach the disk
        deleted = manifest.delete(ids)
        tasks.remove_images(ids)
    for image_id in ids:
        (project_dir / "thumbs" / f"{image_id}.jpg").unlink(missing_ok=True)
    with annotations_lock(project_dir):
        annotations = load_annotations(project_dir)
        if annotations and any(i in annotations.images for i in ids):
            for image_id in ids:
                annotations.images.pop(image_id, None)
            save_annotations(project_dir, annotations)
    forget_images(project_dir, ids)
    return deleted
