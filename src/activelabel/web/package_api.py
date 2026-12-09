"""HTTP API of the export of a whole project as a package zip (#896, docs/DESIGN.md)."""

from __future__ import annotations

import re
import uuid
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse
from pydantic import BaseModel

from activelabel.core.constants import DONE
from activelabel.exporting.version import drop_old_exports, exports_dir
from activelabel.jobs.jobs import Progress
from activelabel.web.errors import ApiError
from activelabel.web.state import AppState, get_state
from activelabel.workspace.package_export import export_project

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
EXPORT_KIND = "project_export"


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
    label = re.sub(r"[^A-Za-z0-9._-]+", "-", project.name).strip("-") or "project"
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
    """The zip a project export job wrote, as a download (it stays for a few hours).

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
    return FileResponse(path, filename=job.result["filename"], media_type="application/zip")
