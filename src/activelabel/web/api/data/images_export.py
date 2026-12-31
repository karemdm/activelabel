"""Routes of "Export N selected" of Images: the selected images and their annotations now, as a zip.

The export is a job (kind ``images_export``) like the export of a dataset version, with the same formats and
the same zip layout (see :mod:`activelabel.exporting.selection`); the browser downloads the zip once done.
"""

from __future__ import annotations

import uuid
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter
from fastapi.responses import FileResponse
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.core.safe_paths import download_label
from activelabel.exporting.selection import MAX_SELECTED, export_selection, selection_data
from activelabel.exporting.version import check_format, drop_old_exports, exports_dir
from activelabel.jobs.jobs import Progress
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import bad_request
from activelabel.web.core.export_jobs import IMAGES_EXPORT, export_zip
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project

router = APIRouter()  # included by the router of the images, which adds /api


class SelectionExportBody(Body):
    """Body of POST /projects/{id}/images/export."""

    ids: list[str] = Field(min_length=1, max_length=MAX_SELECTED)
    format: str
    images: bool = True


@router.post("/projects/{project_id}/images/export")
def start_images_export(
    project_id: int, body: SelectionExportBody, state: AppState = STATE
) -> dict[str, Any]:
    """Start writing the selected images with their annotations now as a zip in YOLO, COCO or CSV format.

    The format and the selection are checked first, so a refusal is answered here and no job starts.

    Args:
        project_id: Id of the project.
        body: ``ids`` (the selected images), ``format`` and ``images`` (``false``: only the labels).
        state: The shared state of the application.

    Returns:
        The job (kind ``images_export``, params ``{format, images, count}``).
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    try:
        check_format(project.task, body.format)
        selection_data(project_dir, project, body.ids)
    except CodedError as error:
        raise bad_request(error) from None
    workspace = state.settings.workspace
    drop_old_exports(workspace)
    target = exports_dir(workspace) / f"{uuid.uuid4().hex}.zip"
    filename = f"{download_label(project.name)}-{len(body.ids)}-images-{body.format}.zip"
    job = partial(
        _export_job, project_dir, project, list(body.ids), body.format, body.images, target, filename
    )
    params = {"format": body.format, "images": body.images, "count": len(body.ids)}
    return state.jobs.submit(project_id, IMAGES_EXPORT, job, params).as_dict()


def _export_job(  # noqa: PLR0913 - what the job needs, bound before it is queued
    project_dir: Path,
    project: Project,
    ids: list[str],
    fmt: str,
    images: bool,
    target: Path,
    filename: str,
    progress: Progress,
) -> dict[str, Any]:
    """The work of the job: write the zip, reporting the images written.

    Args:
        project_dir: Folder of the project.
        project: The project.
        ids: The selected images.
        fmt: ``yolo``, ``coco`` or ``csv``.
        images: Whether the image files go into the zip.
        target: The zip to write.
        filename: The name the download gets.
        progress: The handle of the job (canceling it stops the export and removes the zip).

    Returns:
        The summary of the export with ``file`` (the zip's name in the exports folder) and ``filename``.
    """
    summary = export_selection(project_dir, project, ids, fmt, target, images, progress.update)
    return {**summary, "file": target.name, "filename": filename}


@router.get("/projects/{project_id}/images/export/{job_id}")
def download_images_export(project_id: int, job_id: str, state: AppState = STATE) -> FileResponse:
    """The zip an export of selected images wrote, as a download (it stays for a few hours).

    Args:
        project_id: Id of the project.
        job_id: Id of the export job.
        state: The shared state of the application.

    Returns:
        The zip.

    Raises:
        ApiError: 404 ``export_not_found`` for a job that is not such an export of this project, 409
            ``export_not_ready`` while it has not finished well, 404 ``export_gone`` once the zip was removed.
    """
    state.project(project_id)
    path, filename = export_zip(state, project_id, job_id, IMAGES_EXPORT)
    return FileResponse(path, filename=filename, media_type="application/zip")
