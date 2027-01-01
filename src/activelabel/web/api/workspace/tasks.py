"""HTTP API of tasks and jobs (see docs/TASKS.md)."""

from __future__ import annotations

import contextlib
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile

from activelabel.annotate import credentials
from activelabel.annotations import links
from activelabel.core.errors import CodedError
from activelabel.datasets.store import DatasetStore
from activelabel.fiftyone_bridge import sessions
from activelabel.images.video import VideoStore
from activelabel.labels.model import annotations_path
from activelabel.web.core.annotation_check import keep_uploaded_annotations
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, Body, OffsetQuery
from activelabel.web.core.dataset_usage import prune_kept_versions, versions_using_images
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.image_ops import delete_image_files, ingest_uploads
from activelabel.web.core.remote_status import remote_status
from activelabel.web.core.state import AppState, get_state
from activelabel.web.core.task_page import (
    IDS_PATTERN,
    PAGE_MAX,
    SortName,
    StateName,
    id_list,
    job_page,
    task_page,
    without_jobs,
)
from activelabel.web.core.task_view import task_for_ui, task_sets, task_view
from activelabel.workspace import annotator_edits
from activelabel.workspace.tasks_store import (
    MAX_JOB_SIZE,
    STALE_UPLOAD_SECONDS,
    ImageTask,
    TaskNotFound,
    TaskStore,
    as_shown,
    check_job_size,
    clean_name,
    default_name,
    is_cut_off_empty,
)

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
FILES = Annotated[list[UploadFile], File()]


class TaskChanges(Body):
    """Body of PATCH /projects/{id}/tasks/{tid}: only the given fields change."""

    name: str | None = None
    open: bool | None = None


class DeleteTask(Body):
    """Body of DELETE /projects/{id}/tasks/{tid}."""

    confirm: bool = False
    delete_versions: bool = False
    delete_video: bool = False


def _store(state: AppState, project_id: int) -> TaskStore:
    """The task store of a project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The task store of the project.
    """
    state.project(project_id)
    return TaskStore(state.store.dir(project_id))


def _find(store: TaskStore, task_id: int) -> ImageTask:
    """A task by id, or HTTP 404.

    Args:
        store: The task store of the project.
        task_id: Id of the task.

    Returns:
        The task.
    """
    return store.get(task_id)


@router.get("/projects/{project_id}/tasks", dependencies=[QUERY_ONLY_KNOWN])
def list_tasks(
    project_id: int,
    refresh: bool = False,
    remote_state: bool = True,
    q: str = "",
    progress: StateName | Literal[""] = "",
    sort: SortName | Literal[""] = "",
    desc: bool = False,
    offset: OffsetQuery = 0,
    limit: Annotated[int | None, Query(ge=1, le=PAGE_MAX)] = None,
    jobs: bool = True,
    ids: Annotated[str, Query(pattern=IDS_PATTERN)] = "",
    state: AppState = STATE,
) -> dict[str, Any]:
    """The tasks of the project, or one page of them (#1701).

    Without ``limit`` every task comes (the screens of a small project and the other steps); with it, one page
    of the tasks the search and the filter keep, in the order asked for.

    Args:
        project_id: Id of the project.
        refresh: Read the state of the CVAT jobs again instead of reusing a read of the last minute.
        remote_state: False leaves CVAT alone: the tasks come without their ``remote`` and ``cvat`` (the
            annotator only needs the names and jobs; the task table reads them after, from
            ``.../tasks/remote``).
        q: Part of the name, or the id, of the tasks wanted.
        progress: ``todo``, ``partial`` or ``done`` keeps only those tasks, ``missing`` the ones
            with images left to annotate.
        sort: ``created`` (default), ``name``, ``images``, ``jobs``, ``progress`` or ``edited``.
        desc: Largest (or latest) first.
        offset: Tasks skipped.
        limit: Tasks given at most (all of them when absent).
        jobs: False leaves the list of jobs out of each task (``job_count`` still says how many).
        ids: Comma-separated ids: only these tasks, in this order (a search and a page do not apply).
        state: The shared state of the application.

    Returns:
        ``{tasks, total, count, offset, next_number}``: the tasks, how many the search and the filter keep,
        how many the project has, where the page starts and the number of the default name of a new task
        (``Task <n>``).
    """
    store = _store(state, project_id)
    loaded = [t for t in store.load() if not is_cut_off_empty(t, STALE_UPLOAD_SECONDS)]
    active, annotated, waiting = task_sets(state, project_id)
    # an upload cut off shows closed and incomplete (left out when it added nothing, #1828); a GET saves
    # nothing (#903), the next change does
    views = [task_view(as_shown(t, STALE_UPLOAD_SECONDS), active, annotated, waiting) for t in loaded]
    _add_sessions(state.store.dir(project_id), views)
    if ids:
        by_id = {v["id"]: v for v in views}
        page = [by_id[i] for i in id_list(ids) if i in by_id]
        total = len(page)
    else:
        page, total = task_page(
            views, query=q, state=progress, sort=sort, desc=desc, offset=offset, limit=limit
        )
    if remote_state:
        _add_remote(state, project_id, page, refresh)
    if not jobs:
        page = [without_jobs(v) for v in page]
    return {
        "tasks": page,
        "total": total,
        "count": len(views),
        "offset": offset,
        "next_number": int(default_name(loaded).split()[-1]),
    }


@router.get("/projects/{project_id}/tasks/remote", dependencies=[QUERY_ONLY_KNOWN])
def tasks_remote(
    project_id: int,
    ids: Annotated[str, Query(pattern=IDS_PATTERN)] = "",
    refresh: bool = False,
    state: AppState = STATE,
) -> dict[str, Any]:
    """What CVAT says about some tasks, read apart from the list so a slow CVAT never holds it (#1701).

    Args:
        project_id: Id of the project.
        ids: Comma-separated task ids (all the tasks when empty).
        refresh: Read the state of the CVAT jobs again instead of reusing a read of the last minute.
        state: The shared state of the application.

    Returns:
        ``{tasks: {task id: {cvat, remote?}}, linked}``: why each task can or cannot be opened in CVAT, its
        CVAT task and
        jobs when CVAT answered, and whether any task is linked with CVAT.
    """
    store = _store(state, project_id)
    wanted = set(id_list(ids))
    views: list[dict[str, Any]] = [{"id": t.id} for t in store.load() if not wanted or t.id in wanted]
    _add_remote(state, project_id, views, refresh)
    link = links.get_link(state.store.dir(project_id), "cvat")
    return {
        "tasks": {str(v["id"]): {k: v[k] for k in ("cvat", "remote") if k in v} for v in views},
        "linked": bool((link or {}).get("tasks")),
    }


@router.get("/projects/{project_id}/tasks/{task_id}/jobs", dependencies=[QUERY_ONLY_KNOWN])
def task_jobs(
    project_id: int,
    task_id: int,
    q: str = "",
    progress: StateName | Literal[""] = "",
    offset: OffsetQuery = 0,
    limit: Annotated[int | None, Query(ge=1, le=PAGE_MAX)] = None,
    remote_state: bool = False,
    state: AppState = STATE,
) -> dict[str, Any]:
    """The jobs of one task, or one page of them (#1701).

    Args:
        project_id: Id of the project.
        task_id: Id of the task.
        q: Digits of the job number.
        progress: ``todo``, ``partial`` or ``done`` keeps only those jobs, ``missing`` the ones
            with images left to annotate.
        offset: Jobs skipped.
        limit: Jobs given at most (all of them when absent).
        remote_state: Add each job's state in CVAT (``remote``: state, stage, assignee) when the task is
            linked.
        state: The shared state of the application.

    Returns:
        ``{task: {id, name}, jobs, total, count, offset}``.
    """
    store = _store(state, project_id)
    view = task_view(as_shown(_find(store, task_id), STALE_UPLOAD_SECONDS), *task_sets(state, project_id))
    page, total = job_page(view["jobs"], query=q, state=progress, offset=offset, limit=limit)
    if remote_state:
        found = remote_status(state, project_id).get(str(task_id)) or {}
        remote_jobs = {j["n"]: j for j in found.get("jobs") or []}
        page = [{**j, "remote": remote_jobs[j["n"]]} if j["n"] in remote_jobs else j for j in page]
    task = {"id": view["id"], "name": view["name"]}
    return {"task": task, "jobs": page, "total": total, "count": len(view["jobs"]), "offset": offset}


def _add_sessions(project_dir: Path, views: list[dict[str, Any]]) -> None:
    """Writes on each task its newest edit session, when it has one.

    Args:
        project_dir: Folder of the project.
        views: The tasks (changed in place).
    """
    last = _last_sessions(project_dir)
    saved = _annotations_saved(project_dir)
    bare = [v for v in views if v["id"] not in last and (v["annotated"] or v["waiting"])]
    fixed = annotator_edits.baseline(project_dir, [v["id"] for v in bare], saved) if bare else {}
    for view in views:
        if view["id"] in last:
            view["last_session"] = last[view["id"]]
        elif view["id"] in fixed:
            # labels that came without a session: the time is fixed per task, so a save in another task
            # does not change it (#3273, #4402)
            view["last_session"] = {"tool": "project", "at": fixed[view["id"]], "status": "saved"}


def _add_remote(state: AppState, project_id: int, views: list[dict[str, Any]], refresh: bool) -> None:
    """Writes on each task its CVAT task and jobs (``remote``), or why it has none (``cvat``).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        views: The tasks (changed in place).
        refresh: Read the state of the CVAT jobs again instead of reusing a read of the last minute.
    """
    remote = remote_status(state, project_id, refresh)
    configured = credentials.is_configured(credentials.load_settings(state.settings.workspace, "cvat"))
    link = links.get_link(state.store.dir(project_id), "cvat")
    for view in views:
        found = remote.get(str(view["id"]))
        if found and found.get("missing"):  # CVAT answered without it: deleted there (#684)
            view["cvat"] = found["missing"]
            continue
        if found:
            view["remote"] = found
        view["cvat"] = "ready" if "remote" in view else cvat_reason(view["id"], configured, link)


def _annotations_saved(project_dir: Path) -> str:
    """When the labels of the project were last written (for a task with labels and no session).

    Args:
        project_dir: Folder of the project.

    Returns:
        The ISO time (UTC) of the last write of the annotations file, or an empty text when there is none.
    """
    try:
        stamp = annotations_path(project_dir).stat().st_mtime
    except OSError:
        return ""
    return datetime.fromtimestamp(stamp, UTC).isoformat(timespec="seconds")


def _last_sessions(project_dir: Path) -> dict[int, dict[str, str]]:
    """The newest edit session of each task (docs/ANNOTATION.md): its tool, when it was made and its state.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{task id: {tool, at, status}}`` for the tasks that have a session of their own or a save of the
        annotator of the application (``tool`` is then ``annotator``).
    """
    found: dict[int, dict[str, str]] = {}
    for session in sessions.list_sessions(project_dir):  # newest first
        task = session.get("task")
        if isinstance(task, int) and task not in found:
            found[task] = {
                "tool": str(session["tool"]),
                "at": str(session["created"]),
                "status": str(session["status"]),
            }
    for task, at in annotator_edits.latest(
        project_dir
    ).items():  # the annotator of the application: newest wins
        if task not in found or at > found[task]["at"]:
            found[task] = {"tool": "annotator", "at": at, "status": "saved"}
    return found


def cvat_reason(task_id: int, configured: bool, link: dict[str, Any] | None) -> str:
    """Why a task has no CVAT task to open.

    Args:
        task_id: the local task.
        configured: whether the CVAT connection is set up.
        link: the project's link with CVAT, or None.

    Returns:
        ``not_configured`` (no CVAT connection), ``not_linked`` (the project is not linked with a CVAT
        project), ``not_synchronised`` (the task is not in CVAT yet) or ``unreachable`` (it is, but CVAT
        did not answer). A task CVAT answered without is ``removed_remote`` (``remote_gone`` when the CVAT
        project itself is gone): :func:`remote_status` says so.
    """
    if not configured:
        return "not_configured"
    if not link:
        return "not_linked"
    return "unreachable" if str(task_id) in ((link.get("tasks")) or {}) else "not_synchronised"


def _whole_number(text: str) -> int | None:
    """``text`` as an integer (None when empty).

    Args:
        text: The text to read.

    Returns:
        The number, or ``None`` when the text is empty.

    Raises:
        CodedError: ``job_size_invalid``, the code of every wrong job size (translated by the screens).
    """
    if not text.strip():
        return None
    try:
        return int(text)
    except ValueError:
        raise CodedError(
            "job_size_invalid",
            f"Images per job must be a whole number from 1 to {MAX_JOB_SIZE} (or empty).",
            max=MAX_JOB_SIZE,
        ) from None


@router.post("/projects/{project_id}/tasks")
def create_task(
    project_id: int,
    files: FILES,
    name: Annotated[str, Form()] = "",
    job_size: Annotated[str, Form()] = "",
    open: Annotated[bool, Form()] = True,
    state: AppState = STATE,
) -> dict[str, Any]:
    """Create a task from uploaded images and .zip archives.

    The task stays ``open`` (later chunks can be appended) until it is closed with PATCH, unless
    ``open`` is false; a task created closed with no image added is refused (HTTP 400). Name and
    images per job are checked before any image is stored.

    Args:
        project_id: Id of the project.
        files: The uploaded files.
        name: Name of the task.
        job_size: Images per job, as text (empty for the default).
        open: Keep the task open for later chunks.
        state: The shared state of the application.

    Returns:
        ``{task, report}``; when annotation files came along, ``report.annotations_token`` is the token of
        the copy kept for step 2 (null when they could not be used).
    """
    manifest = state.manifest(project_id)
    store = TaskStore(state.store.dir(project_id))
    try:
        size = check_job_size(_whole_number(job_size))
        task_name = clean_name(name) if name.strip() else None
        if task_name:
            store.check_name_free(task_name)  # before any image is stored
    except (ValueError, CodedError) as exc:
        raise bad_request(exc) from None
    with store.locked():  # ingest and registration are atomic
        store.ensure()  # migrate before the new images exist
        report, added = ingest_uploads(manifest, files)
        if not added and not open:
            raise ApiError(400, "no_images_added", "No image was added to the task.", report=report)
        task = store.create(task_name, size, added, open=open)
    if report["other_files_count"]:  # annotation files came with the images: step 2 opens with their report
        report["annotations_token"] = keep_uploaded_annotations(state, project_id, files)
    return {"task": task_for_ui(state, project_id, task), "report": report}


@router.post("/projects/{project_id}/tasks/{task_id}/images")
def append_images(project_id: int, task_id: int, files: FILES, state: AppState = STATE) -> dict[str, Any]:
    """Append uploaded images to an open task (a later chunk of the same upload).

    Args:
        project_id: Id of the project.
        task_id: Id of the task.
        files: The uploaded files.
        state: The shared state of the application.

    Returns:
        The ingest report.
    """
    manifest = state.manifest(project_id)
    store = TaskStore(state.store.dir(project_id))
    store.close_stale(STALE_UPLOAD_SECONDS)  # a chunk after a long pause finds its task closed, as listed
    with store.locked():  # nothing is stored unless the task exists and is open
        if not _find(store, task_id).open:
            raise ApiError(409, "task_closed", "This task is closed: its images are fixed.")
        report, added = ingest_uploads(manifest, files)
        store.append(task_id, added)
    if report["other_files_count"]:
        report["annotations_token"] = keep_uploaded_annotations(state, project_id, files)
    return report


@router.patch("/projects/{project_id}/tasks/{task_id}")
def change_task(project_id: int, task_id: int, body: TaskChanges, state: AppState = STATE) -> dict[str, Any]:
    """Rename a task and/or close it (``open: false``). Reopening a closed task is refused (HTTP 409).

    Closing a task that holds no image (an upload that added nothing) removes it: the answer then has
    ``removed: true``.

    Args:
        project_id: Id of the project.
        task_id: Id of the task.
        body: The new name and/or ``open: false``.
        state: The shared state of the application.

    Returns:
        The task (with ``removed: true`` when it was empty and got removed).
    """
    store = _store(state, project_id)
    with store.locked():
        task = _find(store, task_id)
        if body.open and not task.open:
            raise ApiError(409, "task_closed", "A closed task cannot be reopened.")
        try:
            if body.name is not None:
                task = store.rename(task_id, body.name)
            if body.open is False:
                task = store.close(task_id)
                if not task.images:  # an upload that added nothing (all duplicates) leaves no empty task
                    store.delete(task_id)
                    return {**task_for_ui(state, project_id, task), "removed": True}
        except ValueError as exc:
            raise bad_request(exc) from exc
    return task_for_ui(state, project_id, task)


def _labelled(prefix: str, numbers: list[int]) -> str:
    """Numbers as readable text, as the screens name them.

    Args:
        prefix: ``v`` for versions, ``#`` for runs.
        numbers: The numbers.

    Returns:
        For example ``v1, v2``.
    """
    return ", ".join(f"{prefix}{n}" for n in numbers)


def _own_video(
    state: AppState, project_id: int, task: ImageTask, tasks: list[ImageTask]
) -> dict[str, Any] | None:
    """The source video of a task that no other task uses: deleting the task may delete it too (#3114).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        task: The task (its ``source.video`` names the video it was made from).
        tasks: Every task of the project.

    Returns:
        ``{id, name, bytes}`` of the video, or None when the task is not from a video, the file is gone or
        another task still uses it.
    """
    video_id = (task.source or {}).get("video")
    if not video_id or any((t.source or {}).get("video") == video_id for t in tasks if t.id != task.id):
        return None
    try:
        info = VideoStore(state.store.dir(project_id)).get(str(video_id))
    except KeyError:
        return None
    return {"id": info.id, "name": info.name, "bytes": info.size_bytes}


@router.get("/projects/{project_id}/tasks/{task_id}/delete-impact")
def task_delete_impact(project_id: int, task_id: int, state: AppState = STATE) -> dict[str, Any]:
    """What deleting a task does to the split versions, asked before the confirmation.

    Args:
        project_id: Id of the project.
        task_id: Id of the task.
        state: The shared state of the application.

    Returns:
        ``{versions, details, images, runs, models, video}`` as in :func:`versions_using_images`: the versions
        that hold images of the task (deleting the task deletes them), the finished runs that used them (they
        cannot be repeated) and the saved models trained on them (they keep working); ``video`` is
        ``{id, name, bytes}`` of the source video when only this task uses it (it stays unless the deletion
        asks for it, #3114), else None.
    """
    store = _store(state, project_id)
    task = _find(store, task_id)
    used = versions_using_images(state, project_id, set(task.images))
    impact = {key: used[key] for key in ("versions", "details", "images", "runs", "models")}
    return {**impact, "video": _own_video(state, project_id, task, store.load())}


@router.delete("/projects/{project_id}/tasks/{task_id}")
def delete_task(
    project_id: int, task_id: int, body: DeleteTask | None = None, state: AppState = STATE
) -> dict[str, int]:
    """Delete a task and its images (files, thumbnails, annotations). Needs ``confirm: true``.

    Refused with 409 ``task_used_by_versions`` while a dataset version holds images of the task (the
    version could not be used or exported afterwards): ``delete_versions: true`` deletes those versions
    too. Runs and models trained on them are kept (they cannot be repeated); a version used by a queued or
    running run is refused with 409 ``dataset_in_use``. The video a task was made from stays in the project,
    to extract other frames, unless ``delete_video: true`` and no other task uses it (#3114).

    Args:
        project_id: Id of the project.
        task_id: Id of the task.
        body: The confirmation (without it, 400 ``confirm_required``), ``delete_versions`` to delete the
            versions that use the task and ``delete_video`` to delete its source video too (when no other
            task uses it).
        state: The shared state of the application.

    Returns:
        ``{deleted}``: how many images were deleted.
    """
    store = _store(state, project_id)
    _find(store, task_id)  # 404 before 400: an unknown task needs no confirmation
    if body is None or not body.confirm:
        raise ApiError(
            400,
            "confirm_required",
            "Deleting a task deletes its images and cannot be undone: confirm it first.",
        )
    # the admission lock first, as every write of the project takes it: a job cannot start meanwhile
    with state.idle(project_id, training=True), store.locked():
        task = _find(store, task_id)
        used = versions_using_images(state, project_id, set(task.images))
        if used["versions"] and not body.delete_versions:
            raise ApiError(
                409,
                "task_used_by_versions",
                f"Data split version(s) {_labelled('v', used['versions'])} use {used['images']} image(s) of "
                "this task: deleting it would break them. Delete the task together with those versions "
                "to go on.",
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
                f"Training run(s) {_labelled('#', used['active_runs'])} use these versions and have not "
                "finished: cancel them first.",
                runs=used["active_runs"],
            )
        datasets = DatasetStore(state.store.dir(project_id))
        for number in used["versions"]:
            datasets.delete(number)
        prune_kept_versions(state, project_id)
        # images first: their task goes with its last image; deleting the task first would leave
        # them without a task for a moment, and reading the tasks would rebuild one with a new id
        deleted = delete_image_files(state, project_id, list(task.images))
        with contextlib.suppress(TaskNotFound):
            store.delete(task_id)  # a task that had no images
        video = (task.source or {}).get("video")
        if video and body.delete_video:
            VideoStore(state.store.dir(project_id)).drop_if_unused(str(video), store.load())
        return {"deleted": deleted}
