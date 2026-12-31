"""The zips of the export jobs: where a finished export can be downloaded again, while its file exists.

A project export (``project_export``), a dataset version export (``dataset_export``) and an export of the
images selected in Images (``images_export``) each write one zip in
the exports folder of the workspace; the zips are removed a few hours later (see
:func:`activelabel.exporting.version.drop_old_exports`). The Activity page offers "Download again" while the
zip is there; the download routes read the job the same way (in memory or, after a restart, in the history).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.constants import DONE
from activelabel.exporting.version import exports_dir
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

PROJECT_EXPORT = "project_export"
DATASET_EXPORT = "dataset_export"
IMAGES_EXPORT = "images_export"
#: The kinds of jobs that write a zip of the project.
EXPORT_KINDS = (PROJECT_EXPORT, DATASET_EXPORT, IMAGES_EXPORT)
NOT_FOUND = "This export does not exist (it is older than the history keeps)."
NOT_READY = "This export has not finished: wait for it, or export again."
GONE = "The zip of this export was removed after a few hours: export again."


def zip_path(workspace: Path, job: dict[str, Any]) -> Path | None:
    """The zip a finished export job wrote, when it still exists.

    Args:
        workspace: The workspace folder.
        job: The job as JSON-ready data.

    Returns:
        The path, or None when the job did not finish well, names no file or the file was removed.
    """
    name = (job.get("result") or {}).get("file")
    if job.get("status") != DONE or not isinstance(name, str) or not name:
        return None
    path = exports_dir(workspace) / Path(name).name
    return path if path.is_file() else None


def project_zips(state: AppState, project_id: int) -> list[Path]:
    """The zips of the finished exports of a project that are still in the exports folder.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        Their paths (project, dataset version and selected images exports alike), each once.
    """
    workspace = state.settings.workspace
    found = (
        zip_path(workspace, job)
        for job in state.job_records()
        if job.get("kind") in EXPORT_KINDS and job.get("project_id") == project_id
    )
    return list(dict.fromkeys(path for path in found if path is not None))


def zips_size(state: AppState, project_id: int) -> int:
    """Bytes of the zips of a project's exports that can still be downloaded (the Storage card counts them).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        Their total size (a zip removed meanwhile counts 0).
    """
    total = 0
    for path in project_zips(state, project_id):
        try:
            total += path.stat().st_size
        except OSError:
            continue
    return total


def remove_project_zips(state: AppState, project_id: int) -> dict[str, int]:
    """Remove the zips of the exports of a project (Storage's "Remove export zips", a deleted project; #1828).

    A zip being downloaded (Windows keeps it open) stays until the next export or start-up removes it.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``{files, bytes}``: how many zips were removed and the disk they freed.
    """
    files = freed = 0
    for path in project_zips(state, project_id):
        try:
            size = path.stat().st_size
            path.unlink()
        except OSError:
            continue
        files += 1
        freed += size
    return {"files": files, "bytes": freed}


def drop_project_zips(state: AppState, project_id: int) -> None:
    """Remove the zips of the exports of a deleted project (#1828).

    Args:
        state: The shared state of the application.
        project_id: Id of the deleted project.
    """
    remove_project_zips(state, project_id)


def download_url(workspace: Path, job: dict[str, Any]) -> str:
    """Where the zip of an export job can be downloaded again.

    Args:
        workspace: The workspace folder.
        job: The job as JSON-ready data.

    Returns:
        The address of the download route, or '' for another kind of job or a zip that is gone.
    """
    kind, project_id, job_id = job.get("kind"), job.get("project_id"), job.get("id")
    if kind not in EXPORT_KINDS or zip_path(workspace, job) is None:
        return ""
    if kind == PROJECT_EXPORT:
        return f"/api/projects/{project_id}/package/{job_id}"
    if kind == IMAGES_EXPORT:
        return f"/api/projects/{project_id}/images/export/{job_id}"
    number = (job.get("params") or {}).get("number")
    return f"/api/projects/{project_id}/datasets/{number}/export/{job_id}" if number is not None else ""


def export_zip(
    state: AppState, project_id: int, job_id: str, kind: str, number: int | None = None
) -> tuple[Path, str]:
    """The zip of an export job of a project, for its download route.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        job_id: Id of the export job.
        kind: ``project_export``, ``dataset_export`` or ``images_export``.
        number: Number of the dataset version (a dataset export only).

    Returns:
        The zip and the name the download gets.

    Raises:
        ApiError: 404 ``export_not_found`` for a job that is not such an export of this project, 409
            ``export_not_ready`` while it has not finished well, 404 ``export_gone`` once the zip was removed.
    """
    job = state.find_job(job_id)
    if (
        job is None
        or job.get("kind") != kind
        or job.get("project_id") != project_id
        or (number is not None and (job.get("params") or {}).get("number") != number)
    ):
        raise ApiError(404, "export_not_found", NOT_FOUND)
    if job.get("status") != DONE:
        raise ApiError(409, "export_not_ready", NOT_READY)
    path = zip_path(state.settings.workspace, job)
    if path is None:
        raise ApiError(404, "export_gone", GONE)
    return path, str(job["result"].get("filename") or path.name)
