"""HTTP API of dataset versions (see docs/DATASETS.md)."""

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
from activelabel.core.errors import CodedError
from activelabel.datasets.options import parse_options
from activelabel.datasets.plan import Plan
from activelabel.datasets.size_stats import size_stats
from activelabel.datasets.splitter import plan_split
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.exporting.version import check_export, drop_old_exports, export_version, exports_dir
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Progress
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.store import QUEUED, RUNNING, RunStore
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.tasks_store import TaskStore

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
EXPORT_KIND = "dataset_export"


class DatasetBody(BaseModel):
    """Body of the preview and create endpoints (the options of docs/DATASETS.md, plus a note)."""

    tasks: list[int] | None = None
    split: dict[str, Any] | None = None
    kfold: int | None = None
    background: bool = False
    seed: int = 42
    videos: str = "auto"
    gap_seconds: float = 0.5
    group_by: str = "none"
    balance_map: bool = False
    folder_level: int = 1
    group_csv: str | dict[str, str] = ""
    base_version: int | None = None
    lock_test: bool = True
    note: str = ""
    allow_empty: bool = False


class DeleteDataset(BaseModel):
    """Body of DELETE /projects/{id}/datasets/{n}."""

    confirm: bool = False
    confirm_runs: bool = False


def _plan(state: AppState, project_id: int, body: DatasetBody) -> Plan:
    """The split plan the request asks for, or HTTP 400 when the options are wrong.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        body: The split options.

    Returns:
        The split plan.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    data = body.model_dump(exclude={"note", "allow_empty"})
    try:
        options = parse_options(data, [t.id for t in TaskStore(project_dir).load()])
        return plan_split(project_dir, project, options)
    except ValueError as error:
        raise bad_request(error) from None


def _numbers(runs: list[int]) -> str:
    """Run numbers as readable text.

    Args:
        runs: Run numbers.

    Returns:
        The numbers as text (``#1, #2``, as the screens name the runs).
    """
    return ", ".join(f"#{n}" for n in runs)


def runs_using(state: AppState, project_id: int, version: int) -> tuple[list[int], list[int]]:
    """Numbers of the unfinished and of the finished training runs that use a dataset version.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        version: Number of the dataset version.

    Returns:
        ``(unfinished, finished)``: numbers of the runs that use the version.
    """
    runs = RunStore(state.store.dir(project_id))
    active: list[int] = []
    finished: list[int] = []
    for run in reversed(runs.list()):
        try:
            if runs.config(run["number"]).dataset != version:
                continue
        except (OSError, ValueError):
            continue  # a run whose configuration is unreadable cannot name its version
        (active if run["status"] in (QUEUED, RUNNING) else finished).append(run["number"])
    return active, finished


def versions_using_images(state: AppState, project_id: int, image_ids: set[str]) -> dict[str, Any]:
    """The dataset versions that hold any of the images, with the runs and models that depend on them.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_ids: Ids of the images (for example those of a task).

    Returns:
        ``{versions, details, images, active_runs, runs, models}``: the version numbers (oldest first), one
        ``{version, images}`` per version with its number of affected images, how many distinct images are
        affected, the numbers of the queued or running runs, of the finished runs, and of the models saved
        from those runs. Empty lists when no version uses the images.
    """
    store = DatasetStore(state.store.dir(project_id))
    details: list[dict[str, int]] = []
    affected: set[str] = set()
    active: list[int] = []
    finished: list[int] = []
    for card in reversed(store.versions()):
        try:
            hit = image_ids.intersection(store.image_ids(card["version"]))
        except (DatasetNotFound, CodedError):
            continue
        if not hit:
            continue
        details.append({"version": card["version"], "images": len(hit)})
        affected |= hit
        now, done = runs_using(state, project_id, card["version"])
        active += now
        finished += done
    runs = sorted(set(finished))
    models = [
        m["number"] for m in reversed(ModelStore(state.store.dir(project_id)).list()) if m.get("run") in runs
    ]
    return {
        "versions": [d["version"] for d in details],
        "details": details,
        "images": len(affected),
        "active_runs": sorted(set(active)),
        "runs": runs,
        "models": models,
    }


def _store(state: AppState, project_id: int) -> DatasetStore:
    """The dataset store of a project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The dataset store of the project.
    """
    state.project(project_id)
    return DatasetStore(state.store.dir(project_id))


@router.get("/projects/{project_id}/datasets")
def list_datasets(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Every dataset version of the project, newest first.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{versions}``, newest first.
    """
    return {"versions": _store(state, project_id).versions()}


@router.post("/projects/{project_id}/datasets/preview")
def preview_dataset(project_id: int, body: DatasetBody, state: AppState = STATE) -> dict[str, Any]:
    """What a version would contain (sizes, stats, warnings); nothing is saved.

    Args:
        project_id: Id of the project.
        body: The split options.
        state: The shared state of the application.

    Returns:
        Sizes, statistics and warnings of the version.
    """
    return _plan(state, project_id, body).preview()


@router.post("/projects/{project_id}/datasets")
def create_dataset(project_id: int, body: DatasetBody, state: AppState = STATE) -> dict[str, Any]:
    """Save a new dataset version and return its summary.

    A hold-out split whose training or validation part (asked to have images) ended up empty is
    refused with 409 unless the body has ``allow_empty: true``: such a version cannot train a model.

    Args:
        project_id: Id of the project.
        body: The split options, a note and ``allow_empty``.
        state: The shared state of the application.

    Returns:
        The summary of the new version.
    """
    plan = _plan(state, project_id, body)
    blocked = [p for p in plan.empty_parts() if p in ("train", "val")]
    if blocked and not body.allow_empty:
        names = " and ".join("training" if p == "train" else "validation" for p in blocked)
        raise ApiError(
            409,
            "dataset_part_empty",
            f"The {names} part would have no images (too few images or groups of images for these "
            "proportions): a model cannot be trained on this version.",
            parts=blocked,
        )
    try:
        return _store(state, project_id).create(plan, body.note)
    except ValueError as error:
        raise bad_request(error) from None


@router.get("/projects/{project_id}/datasets/{number}")
def get_dataset(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """One version without its copy of the labels.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        state: The shared state of the application.

    Returns:
        The version, without its copy of the labels.
    """
    try:
        return _store(state, project_id).get(number)
    except DatasetNotFound:
        raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None


@router.get("/projects/{project_id}/datasets/{number}/sizes")
def dataset_sizes(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """Median sizes of the images and objects of a version, for the size suggestions of training (#977).

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        state: The shared state of the application.

    Returns:
        See :func:`activelabel.datasets.size_stats.size_stats`.
    """
    store = _store(state, project_id)
    try:
        labels = store.read(number).get("labels") or {}
    except DatasetNotFound:
        raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None
    records = Manifest(state.store.dir(project_id)).load()
    return size_stats({i: (r.width, r.height) for i, r in records.items()}, labels)


@router.delete("/projects/{project_id}/datasets/{number}")
def delete_dataset(
    project_id: int, number: int, body: DeleteDataset | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Delete a version (needs ``{"confirm": true}``); its number is not reused.

    Refused with 409 while a queued or running training run uses the version. Finished runs that use
    it cannot be repeated afterwards (saved models keep working): they must be acknowledged with
    ``{"confirm_runs": true}``, otherwise the answer is 409 naming them.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        body: The confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted: true}``.
    """
    store = _store(state, project_id)
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the deletion of this dataset version.")
    active, finished = runs_using(state, project_id, number)
    if active:
        raise ApiError(
            409,
            "dataset_in_use",
            f"Training run(s) {_numbers(active)} use this version and have not finished: cancel them first.",
            runs=active,
        )
    if finished and not body.confirm_runs:
        raise ApiError(
            409,
            "dataset_used_by_runs",
            f"Training run(s) {_numbers(finished)} used this version and could not be repeated after "
            "it is deleted (saved models keep working): confirm to delete it anyway.",
            runs=finished,
        )
    try:
        store.delete(number)
    except DatasetNotFound:
        raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None
    return {"deleted": True}


@router.get("/projects/{project_id}/datasets/{number}/export/check")
def check_dataset_export(
    project_id: int, number: int, format: str, images: bool = True, state: AppState = STATE
) -> dict[str, Any]:
    """What an export of the version would hold; the same refusals as the download, nothing is written.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        format: ``yolo``, ``coco`` or ``csv``.
        images: Whether the image files would be in the zip.
        state: The shared state of the application.

    Returns:
        ``{format, type, images, groups, size_bytes}``.
    """
    state.project(project_id)
    return _check(state.store.dir(project_id), number, format, images)


class ExportBody(BaseModel):
    """Body of the export endpoint."""

    format: str
    images: bool = True


@router.post("/projects/{project_id}/datasets/{number}/export")
def start_dataset_export(
    project_id: int, number: int, body: ExportBody, state: AppState = STATE
) -> dict[str, Any]:
    """Start writing the version as a zip in YOLO, COCO or CSV format (see docs/DATASETS.md).

    The version is checked first, so a refusal (a format the task cannot have, images gone from the project)
    is answered here and no job starts. The job reports the images written and can be cancelled; when it is
    done, :func:`download_dataset_export` serves the zip.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        body: ``format`` (``yolo``, ``coco`` or ``csv``) and ``images`` (``false``: only the labels).
        state: The shared state of the application.

    Returns:
        The job (kind ``dataset_export``, params ``{number, format, images}``).
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    _check(project_dir, number, body.format, body.images)
    workspace = state.settings.workspace
    drop_old_exports(workspace)
    target = exports_dir(workspace) / f"{uuid.uuid4().hex}.zip"
    label = re.sub(r"[^A-Za-z0-9._-]+", "-", project.name).strip("-") or "project"
    filename = f"{label}-v{number}-{body.format}.zip"
    job = partial(_export_job, project_dir, number, body.format, body.images, target, filename)
    params = {"number": number, "format": body.format, "images": body.images}
    return state.jobs.submit(project_id, EXPORT_KIND, job, params).as_dict()


def _check(project_dir: Path, number: int, fmt: str, images: bool) -> dict[str, Any]:
    """What an export would hold, with its refusals as API errors.

    Args:
        project_dir: Folder of the project.
        number: Number of the dataset version.
        fmt: ``yolo``, ``coco`` or ``csv``.
        images: Whether the image files go into the zip.

    Returns:
        ``{format, type, images, groups, size_bytes}``.

    Raises:
        ApiError: 404 ``dataset_not_found``, or 400 with the code of the refusal.
    """
    try:
        return check_export(project_dir, number, fmt, images)
    except DatasetNotFound:
        raise ApiError(404, "dataset_not_found", "This dataset version does not exist.") from None
    except CodedError as error:
        raise bad_request(error) from None


def _export_job(
    project_dir: Path, number: int, fmt: str, images: bool, target: Path, filename: str, progress: Progress
) -> dict[str, Any]:
    """The work of an export job: write the zip, reporting the images written.

    Args:
        project_dir: Folder of the project.
        number: Number of the dataset version.
        fmt: ``yolo``, ``coco`` or ``csv``.
        images: Whether the image files go into the zip.
        target: The zip to write.
        filename: The name the download gets.
        progress: The handle of the job (cancelling it stops the export and removes the zip).

    Returns:
        The summary of :func:`check_export` with ``file`` (the zip's name in the exports folder) and
        ``filename``.
    """
    summary = export_version(project_dir, number, fmt, target, images, progress.update)
    return {**summary, "file": target.name, "filename": filename}


@router.get("/projects/{project_id}/datasets/{number}/export/{job_id}")
def download_dataset_export(
    project_id: int, number: int, job_id: str, state: AppState = STATE
) -> FileResponse:
    """The zip an export job wrote, as a download (it stays for a few hours; see docs/DATASETS.md).

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        job_id: Id of the export job.
        state: The shared state of the application.

    Returns:
        The zip.

    Raises:
        ApiError: 404 ``export_not_found`` for a job that is not an export of this version, 409
            ``export_not_ready`` while it has not finished well, 404 ``export_gone`` once the zip was removed.
    """
    state.project(project_id)
    try:
        job = state.jobs.get(job_id)
    except KeyError:
        job = None
    if (
        job is None
        or job.kind != EXPORT_KIND
        or job.project_id != project_id
        or job.params["number"] != number
    ):
        raise ApiError(404, "export_not_found", "This export does not exist (the server may have restarted).")
    if job.status != DONE:
        raise ApiError(409, "export_not_ready", "This export has not finished: wait for it, or export again.")
    path = exports_dir(state.settings.workspace) / job.result["file"]
    if not path.is_file():
        raise ApiError(
            404, "export_gone", "The zip of this export was removed after a few hours: export again."
        )
    return FileResponse(path, filename=job.result["filename"], media_type="application/zip")
