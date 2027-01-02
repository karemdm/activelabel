"""HTTP API of dataset versions (see docs/DATASETS.md)."""

from __future__ import annotations

import asyncio
import threading
import uuid
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool

from activelabel.core.errors import CodedError
from activelabel.core.safe_paths import download_label
from activelabel.datasets.group_csv import keep_upload, parse_group_csv, uploaded
from activelabel.datasets.options import parse_options
from activelabel.datasets.plan import Plan
from activelabel.datasets.splitter import SplitStopped, plan_split
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.exporting.version import check_export, drop_old_exports, export_version, exports_dir
from activelabel.jobs.jobs import Job, Progress
from activelabel.web.api.data.dataset_changes import router as changes_router
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, Body, OffsetQuery
from activelabel.web.core.dataset_usage import models_using, prune_kept_versions, runs_using
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.export_jobs import export_zip
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.tasks_store import TaskStore

MAX_PAGE = 200  # the most versions one call returns
router = APIRouter(prefix="/api")
router.include_router(changes_router)
STATE = Depends(get_state)
EXPORT_KIND = "dataset_export"
#: How often a preview under way checks that the screen still waits for it (#1951).
WATCH_SECONDS = 0.5


class DatasetBody(Body):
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
    group_csv_upload: str = ""
    group_csv_version: int | None = None
    base_version: int | None = None
    lock_test: bool = True
    note: str = ""
    allow_empty: bool = False


class GroupCsvBody(Body):
    """Body of POST /projects/{id}/datasets/group-csv: the text of the CSV of groups."""

    text: str


class DatasetNote(Body):
    """Body of PATCH /projects/{id}/datasets/{n}: the new note of the version."""

    note: str = ""


class DeleteDataset(Body):
    """Body of DELETE /projects/{id}/datasets/{n}."""

    confirm: bool = False
    confirm_runs: bool = False


def _plan(
    state: AppState, project_id: int, body: DatasetBody, stop: Callable[[], bool] = lambda: False
) -> Plan:
    """The split plan the request asks for, or HTTP 400 when the options are wrong.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        body: The split options.
        stop: True stops the split on the way (the screen gave the preview up).

    Returns:
        The split plan.

    Raises:
        ApiError: 400 for wrong options, 404 for an unknown base version, 409 ``preview_stopped``.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    data = body.model_dump(exclude={"note", "allow_empty", "group_csv_upload", "group_csv_version"})
    try:
        if body.group_by == "csv" and body.group_csv_upload:
            data["group_csv"] = uploaded(body.group_csv_upload)
        elif body.group_by == "csv" and body.group_csv_version is not None:
            data["group_csv"] = (
                _store(state, project_id).read(body.group_csv_version)["options"].get("group_csv") or ""
            )
        options = parse_options(data, [t.id for t in TaskStore(project_dir).load()])
        return plan_split(project_dir, project, options, stop)
    except SplitStopped:
        raise ApiError(
            409, "preview_stopped", "The preview was stopped: other options were asked for."
        ) from None
    except ValueError as error:
        raise bad_request(error) from None


#: How many run numbers an error names; the others are only counted (#1775: a version used by 300 runs).
SHOWN_RUNS = 5


def _numbers(runs: list[int]) -> str:
    """Run numbers as readable text, the first :data:`SHOWN_RUNS` of them.

    Args:
        runs: Run numbers.

    Returns:
        The numbers as text (``#1, #2``, as the screens name the runs; ``, …`` when some are left out).
    """
    shown = ", ".join(f"#{n}" for n in runs[:SHOWN_RUNS])
    return shown + (", …" if len(runs) > SHOWN_RUNS else "")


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


@router.get("/projects/{project_id}/datasets", dependencies=[QUERY_ONLY_KNOWN])
def list_datasets(
    project_id: int,
    limit: int | None = Query(None, ge=1, le=MAX_PAGE),
    offset: OffsetQuery = 0,
    sort: Literal["version", "created", "images"] = "version",
    desc: bool = True,
    state: AppState = STATE,
) -> dict[str, Any]:
    """The dataset versions of the project, newest first, a page at a time when ``limit`` is given.

    Args:
        project_id: Id of the project.
        limit: The most versions to return (none: all of them; 1 to 200).
        offset: How many versions of the order asked to skip.
        sort: The column the whole list is ordered by before it is cut into pages: ``version``, ``created`` or
            ``images``.
        desc: Largest, latest or newest first (the default); false for the smallest or oldest first.
        state: The shared state of the application.

    Returns:
        ``{versions, total}``: the summaries of the page in the order asked, and how many versions there are.
    """
    store = _store(state, project_id)
    return {"versions": store.versions(offset, limit, sort=sort, desc=desc), "total": store.total()}


@router.post("/projects/{project_id}/datasets/group-csv")
def upload_group_csv(project_id: int, body: GroupCsvBody, state: AppState = STATE) -> dict[str, Any]:
    """Read a CSV of groups once: the previews and the new version then send its token (#1775).

    Args:
        project_id: Id of the project.
        body: The text of the CSV.
        state: The shared state of the application.

    Returns:
        ``{token, images}``: the token to send as ``group_csv_upload`` and how many images the CSV names.
    """
    state.project(project_id)
    try:
        pairs = parse_group_csv(body.text)
    except ValueError as error:
        raise bad_request(error) from None
    return {"token": keep_upload(pairs), "images": len(pairs)}


def _preview(state: AppState, project_id: int, body: DatasetBody, stop: Callable[[], bool]) -> dict[str, Any]:
    """The preview of a version (see :func:`preview_dataset`), computed in a worker thread.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        body: The split options.
        stop: True stops the split on the way.

    Returns:
        Sizes, statistics and warnings of the version; a version equal to the newest one says so
        (``inherit_identical``): saving it gives that version back.
    """
    plan = _plan(state, project_id, body, stop)
    same = _store(state, project_id).same_as_last(plan)
    if same is not None and not any(w.get("code") == "inherit_identical" for w in plan.warnings):
        plan.warnings.append({"code": "inherit_identical", "version": same})
    return plan.preview()


@router.post("/projects/{project_id}/datasets/preview")
async def preview_dataset(
    project_id: int, body: DatasetBody, request: Request, state: AppState = STATE
) -> dict[str, Any]:
    """What a version would contain (sizes, stats, warnings); nothing is saved.

    The screen asks again at each change of an option and gives up the older preview: when the request is
    gone, the split stops at its next step instead of going on for nobody (#1951).

    Args:
        project_id: Id of the project.
        body: The split options.
        request: The request, to notice that the screen went away.
        state: The shared state of the application.

    Returns:
        Sizes, statistics and warnings of the version.
    """
    gone = threading.Event()
    work = asyncio.ensure_future(run_in_threadpool(_preview, state, project_id, body, gone.is_set))
    while not gone.is_set():
        done, _ = await asyncio.wait({work}, timeout=WATCH_SECONDS)
        if done:
            break
        if await request.is_disconnected():
            gone.set()
    return await work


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
        The summary of the new version, or of the newest one with ``existing: true`` when nothing would
        differ from it (see :meth:`DatasetStore.create`).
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
    return _store(state, project_id).get(number)


@router.patch("/projects/{project_id}/datasets/{number}")
def edit_dataset_note(
    project_id: int, number: int, body: DatasetNote, state: AppState = STATE
) -> dict[str, Any]:
    """Change the note of a version (#1771); its images and parts do not change.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        body: The new note (empty removes it).
        state: The shared state of the application.

    Returns:
        The summary of the version.
    """
    try:
        return _store(state, project_id).set_note(number, body.note)
    except ValueError as error:
        raise bad_request(error) from None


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
    return _store(state, project_id).sizes(number)


@router.get("/projects/{project_id}/datasets/{number}/runs")
def dataset_runs(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """The training runs that use a version, asked before it is deleted (the first dialog names them).

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        state: The shared state of the application.

    Returns:
        ``{active, finished, models, exports}``: the first two are ``{runs, count}``, the first
        :data:`SHOWN_RUNS` run numbers and how many there are; ``active`` are the queued or running runs
        (they block the deletion); ``models`` is ``{models, count}`` for the saved models trained on the
        version (they stay and keep working); ``exports`` is ``{count}``, the exports of the version queued
        or running (they block the deletion too, #4570).
    """
    if not _store(state, project_id).exists(number):  # not read: a version of 20,000 images is 20 MB
        raise DatasetNotFound(number)
    active, finished = runs_using(state, project_id, number)
    saved = models_using(state, project_id, [number], finished)
    return {
        "active": {"runs": active[:SHOWN_RUNS], "count": len(active)},
        "finished": {"runs": finished[:SHOWN_RUNS], "count": len(finished)},
        "models": {"models": saved[:SHOWN_RUNS], "count": len(saved)},
        "exports": {"count": len(_exporting(state, project_id, number))},
    }


@router.delete("/projects/{project_id}/datasets/{number}")
def delete_dataset(
    project_id: int, number: int, body: DeleteDataset | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Delete a version (needs ``{"confirm": true}``); its number is not reused.

    Refused with 409 while a queued or running training run uses the version. Finished runs that use
    it cannot be repeated afterwards (saved models keep working): they must be acknowledged with
    ``{"confirm_runs": true}``, otherwise the answer is 409. Both answers name the first
    :data:`SHOWN_RUNS` runs (``runs``) and count them all (``count``).

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        body: The confirmation.
        state: The shared state of the application.

    Returns:
        ``{deleted: true}``.

    Raises:
        ApiError: 404 ``dataset_not_found``, before anything else; 400 ``confirm_required`` without the
            confirmation (also without a body).
    """
    store = _store(state, project_id)
    if not store.exists(number):  # 404 before 400: an unknown version needs no confirmation
        raise DatasetNotFound(number)
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the deletion of this dataset version.")
    with state.starting(project_id):  # the check and the deletion are one step against a run being queued
        _delete_checked(state, store, project_id, number, body.confirm_runs)
    return {"deleted": True}


def _exporting(state: AppState, project_id: int, number: int) -> list[Job]:
    """The export jobs of a version that are queued or running.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        number: Number of the dataset version.

    Returns:
        The jobs.
    """
    return [
        j for j in state.jobs.active(project_id) if j.kind == EXPORT_KIND and j.params.get("number") == number
    ]


def _delete_checked(
    state: AppState, store: DatasetStore, project_id: int, number: int, confirm_runs: bool
) -> None:
    """Refuse the deletion of a version used by runs (unless confirmed) or being exported, then delete it.

    Args:
        state: The shared state of the application.
        store: The versions of the project.
        project_id: Id of the project.
        number: Number of the dataset version.
        confirm_runs: Whether the finished runs that used the version are acknowledged.

    Raises:
        ApiError: 409 ``dataset_in_use``, ``dataset_exporting`` or ``dataset_used_by_runs``; 404
            ``dataset_not_found``.
    """
    active, finished = runs_using(state, project_id, number)
    exporting = _exporting(state, project_id, number)
    if exporting:  # it would fail half written with dataset_not_found (#4534)
        raise ApiError(
            409,
            "dataset_exporting",
            "An export of this version is queued or running: wait for it or cancel it first.",
            count=len(exporting),
        )
    if active:
        raise ApiError(
            409,
            "dataset_in_use",
            f"Training run(s) {_numbers(active)} use this version and have not finished: cancel them first.",
            runs=active[:SHOWN_RUNS],
            count=len(active),
        )
    if finished and not confirm_runs:
        raise ApiError(
            409,
            "dataset_used_by_runs",
            f"Training run(s) {_numbers(finished)} used this version and could not be repeated after "
            "it is deleted (saved models keep working): confirm to delete it anyway.",
            runs=finished[:SHOWN_RUNS],
            count=len(finished),
        )
    store.delete(number)
    prune_kept_versions(state, project_id)  # its parts stay only for the models trained on it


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


class ExportBody(Body):
    """Body of the export endpoint."""

    format: str
    images: bool = True


@router.post("/projects/{project_id}/datasets/{number}/export")
def start_dataset_export(
    project_id: int, number: int, body: ExportBody, state: AppState = STATE
) -> dict[str, Any]:
    """Start writing the version as a zip in YOLO, COCO or CSV format (see docs/DATASETS.md).

    The version is checked first, so a refusal (a format the task cannot have, images gone from the project)
    is answered here and no job starts. The job reports the images written and can be canceled; when it is
    done, :func:`download_dataset_export` serves the zip.

    Args:
        project_id: Id of the project.
        number: Number of the dataset version.
        body: ``format`` (``yolo``, ``coco`` or ``csv``) and ``images`` (``false``: only the labels).
        state: The shared state of the application.

    Returns:
        The job (kind ``dataset_export``, params ``{number, format, images}``), or the same export already
        queued or running.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    _check(project_dir, number, body.format, body.images)
    workspace = state.settings.workspace
    drop_old_exports(workspace)
    target = exports_dir(workspace) / f"{uuid.uuid4().hex}.zip"
    label = download_label(project.name)
    filename = f"{label}-v{number}-{body.format}.zip"
    job = partial(_export_job, project_dir, number, body.format, body.images, target, filename)
    params = {"number": number, "format": body.format, "images": body.images}
    return state.jobs.submit_once(project_id, EXPORT_KIND, job, params).as_dict()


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
        progress: The handle of the job (canceling it stops the export and removes the zip).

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
    path, filename = export_zip(state, project_id, job_id, EXPORT_KIND, number)
    return FileResponse(path, filename=filename, media_type="application/zip")
