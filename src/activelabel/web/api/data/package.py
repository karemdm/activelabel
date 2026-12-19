"""HTTP API of the export of a whole project as a package zip (#896, docs/DESIGN.md)."""

from __future__ import annotations

import shutil
import uuid
from functools import partial
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from activelabel.core.constants import DONE
from activelabel.core.errors import CodedError
from activelabel.core.safe_paths import download_label
from activelabel.exporting.version import drop_old_exports, exports_dir
from activelabel.jobs.jobs import Progress
from activelabel.web.core.body_limit import DISK_RESERVE_BYTES, free_bytes
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.project_overview import project_overview
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.package_export import export_project
from activelabel.workspace.package_import import TEMP, import_package

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
EXPORT_KIND = "project_export"
PACKAGE = Annotated[UploadFile, File()]


class PackageBody(BaseModel):
    """Body of POST /projects/{id}/package."""

    models: bool = False
    runs: bool = False


@router.post("/projects/{project_id}/package")
def start_project_export(project_id: int, body: PackageBody, state: AppState = STATE) -> dict[str, Any]:
    """Start writing the project as a package zip.

    The package holds the images, annotations, tasks and dataset versions, and optionally the saved models
    and the ended runs.

    The job reports the files written and can be cancelled; when it is done, :func:`download_project_export`
    serves the zip.

    Args:
        project_id: Id of the project.
        body: ``models`` and ``runs``: also put them in the package.
        state: The shared state of the application.

    Returns:
        The job (kind ``project_export``, params ``{models, runs}``).
    """
    project = state.project(project_id)
    workspace = state.settings.workspace
    drop_old_exports(workspace)
    target = exports_dir(workspace) / f"{uuid.uuid4().hex}.zip"
    label = download_label(project.name)
    job = partial(
        _export_job, state.store.dir(project_id), workspace, body.models, body.runs, target, f"{label}.zip"
    )
    params = {"models": body.models, "runs": body.runs}
    return state.jobs.submit(project_id, EXPORT_KIND, job, params).as_dict()


def _export_job(
    project_dir: Path,
    workspace: Path,
    models: bool,
    runs: bool,
    target: Path,
    filename: str,
    progress: Progress,
) -> dict[str, Any]:
    """The work of an export job: write the zip, reporting the files written.

    Args:
        project_dir: Folder of the project.
        workspace: The workspace folder.
        models: Also the saved models.
        runs: Also the ended runs.
        target: The zip to write.
        filename: The name the download gets.
        progress: The handle of the job (cancelling it stops the export and removes the zip).

    Returns:
        The package's ``counts`` and ``contents``, with ``file`` (the zip's name in the exports folder) and
        ``filename``.
    """
    manifest = export_project(project_dir, workspace, target, models, runs, progress.update)
    return {**manifest["counts"], **manifest["contents"], "file": target.name, "filename": filename}


@router.get("/projects/{project_id}/package/{job_id}")
def download_project_export(project_id: int, job_id: str, state: AppState = STATE) -> FileResponse:
    """The zip a project export job wrote, as a download (the zip is removed once sent).

    Args:
        project_id: Id of the project.
        job_id: Id of the export job.
        state: The shared state of the application.

    Returns:
        The zip.

    Raises:
        ApiError: 404 ``export_not_found`` for a job that is not an export of this project, 409
            ``export_not_ready`` while it has not finished well, 404 ``export_gone`` once the zip was removed.
    """
    state.project(project_id)
    try:
        job = state.jobs.get(job_id)
    except KeyError:
        job = None
    if job is None or job.kind != EXPORT_KIND or job.project_id != project_id:
        raise ApiError(404, "export_not_found", "This export does not exist (the server may have restarted).")
    if job.status != DONE:
        raise ApiError(409, "export_not_ready", "This export has not finished: wait for it, or export again.")
    path = exports_dir(state.settings.workspace) / job.result["file"]
    if not path.is_file():
        raise ApiError(
            404, "export_gone", "The zip of this export was removed after a few hours: export again."
        )
    return FileResponse(
        path,
        filename=job.result["filename"],
        media_type="application/zip",
        background=BackgroundTask(path.unlink, missing_ok=True),  # the zip is temporary: gone once sent
    )


@router.post("/projects/import-package")
def import_project_package(file: PACKAGE, state: AppState = STATE) -> dict[str, Any]:
    """Import a project package (the zip of an export) as a new project.

    The package is checked before anything is written: its format version (an older one is migrated, a newer
    one is refused), every path in it and the space it needs. The project gets a new id, and its name gets a
    number when the workspace already has one with that name.

    Args:
        file: The zip.
        state: The shared state of the application.

    Returns:
        The new project (see :func:`activelabel.web.core.project_overview.project_overview`).

    Raises:
        ApiError: 400 ``package_invalid``, ``package_incomplete``, ``package_corrupt``, ``package_newer``,
            ``package_path_unsafe``, ``package_too_large`` or the refusal of a migration or of the new
            project.
    """
    workspace = state.settings.workspace
    folder = workspace / TEMP
    folder.mkdir(parents=True, exist_ok=True)
    upload = folder / f"{uuid.uuid4().hex}.zip"
    try:
        with upload.open("wb") as out:
            shutil.copyfileobj(file.file, out, 1024 * 1024)
        free = free_bytes(workspace) - DISK_RESERVE_BYTES
        project = import_package(workspace, state.store, upload, free)
    except CodedError as error:
        raise bad_request(error) from None
    finally:
        upload.unlink(missing_ok=True)
    return project_overview(state, project)
