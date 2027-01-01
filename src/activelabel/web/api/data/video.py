"""HTTP API of videos and tasks made from them (see docs/VIDEO.md)."""

from __future__ import annotations

import hashlib
import logging
import shutil
import uuid
from functools import partial
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, File, HTTPException, Query, Response, UploadFile
from pydantic import ValidationError

from activelabel.core.errors import CodedError
from activelabel.images.ingest import ingest_frames
from activelabel.images.manifest import Manifest
from activelabel.images.video import (
    VIDEO_EXTENSIONS,
    VideoInfo,
    VideoStore,
    check_extraction,
    extract_frames,
    frame_jpeg,
    plan,
    resolve_selection,
)
from activelabel.jobs.jobs import Job, Progress
from activelabel.jobs.scheduler import CPU
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.web.core.task_view import task_for_ui
from activelabel.workspace.tasks_store import ImageTask, TaskStore, check_job_size, clean_name

LOG = logging.getLogger(__name__)
router = APIRouter(prefix="/api")
CHUNK = 1024 * 1024


class Selection(Body):
    """Frames of a video: range, and a step in frames or an interval in seconds."""

    start: int = 0
    stop: int | None = None
    step: int = 1
    every_seconds: float | None = None


class VideoTask(Selection):
    """Body of POST /projects/{id}/tasks/from-video.

    ``skip_similar`` leaves out a frame nearly equal to the last frame taken; off unless asked, so a request
    without it (one saved in the queue before the option existed included) takes every frame of the selection.
    """

    video: str
    name: str | None = None
    job_size: int | None = None
    skip_similar: bool = False


def _videos(state: AppState, project_id: int) -> VideoStore:
    """The video store of a project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The video store of the project.
    """
    state.project(project_id)
    return VideoStore(state.store.dir(project_id))


def _find(videos: VideoStore, video_id: str) -> VideoInfo:
    """A video by id, or HTTP 404.

    Args:
        videos: The video store.
        video_id: Id of the video.

    Returns:
        The video.
    """
    try:
        return videos.get(video_id)
    except KeyError:
        raise ApiError(404, "video_not_found", "This video does not exist.") from None


def _refuse_both_steps(body: Selection) -> None:
    """Refuse a request that gives ``step`` and ``every_seconds`` together: they say the same thing twice.

    Only the routes call this: a request saved in the queue holds both (``step`` is dumped with its default).

    Args:
        body: The selection of the request.

    Raises:
        ApiError: 422 ``video_step_and_seconds`` when the request sets both.
    """
    if "step" in body.model_fields_set and body.every_seconds is not None:
        raise ApiError(
            422,
            "video_step_and_seconds",
            "Give the frames between shots or the seconds between shots, not both.",
        )


def _select(info: VideoInfo, body: Selection) -> tuple[int, int, int]:
    """The frame range a selection means, or HTTP 400 when it is wrong.

    Args:
        info: The video.
        body: The selection (start, stop, step or seconds).

    Returns:
        ``(start, stop, step)`` frame numbers.
    """
    try:
        return resolve_selection(info, body.start, body.stop, body.step, body.every_seconds)
    except ValueError as exc:
        raise bad_request(exc) from None


@router.post("/projects/{project_id}/videos")
def upload_video(
    project_id: int, files: Annotated[list[UploadFile], File(alias="file")], state: AppState = STATE
) -> dict[str, Any]:
    """Store one video (streamed to disk, hashed while written) and read its properties.

    The request has exactly one ``file`` part; a second one is refused (400 ``one_file_only``).

    Args:
        project_id: Id of the project.
        files: The uploaded files.
        state: The shared state of the application.

    Returns:
        The video with its properties.
    """
    if len(files) != 1:
        raise ApiError(400, "one_file_only", "Send one video per request.")
    file = files[0]
    videos = _videos(state, project_id)
    name = file.filename or "video"
    ext = Path(name).suffix.lower()
    if ext not in VIDEO_EXTENSIONS:
        raise ApiError(
            400,
            "video_type_unsupported",
            f"Unsupported video type; use one of: {', '.join(sorted(VIDEO_EXTENSIONS))}.",
            allowed=sorted(VIDEO_EXTENSIONS),
        )
    videos.folder.mkdir(parents=True, exist_ok=True)
    tmp = videos.folder / f".{uuid.uuid4().hex}.part"
    digest, size = hashlib.sha256(), 0
    try:
        with tmp.open("wb") as out:
            while chunk := file.file.read(CHUNK):
                size += len(chunk)
                digest.update(chunk)
                out.write(chunk)
        info = videos.add(Path(name).name, ext, tmp, digest.hexdigest()[:16], size)
    except ValueError as exc:
        raise bad_request(exc) from None
    finally:
        tmp.unlink(missing_ok=True)
    return info.public()


@router.get("/projects/{project_id}/videos")
def list_videos(project_id: int, unused: bool = False, state: AppState = STATE) -> dict[str, Any]:
    """Videos of the project.

    Args:
        project_id: Id of the project.
        unused: Only the videos no task was made from yet (still waiting for their frames to be taken).
        state: The shared state of the application.

    Returns:
        ``{videos}``.
    """
    videos = _videos(state, project_id).list()
    if unused:
        made = {(t.source or {}).get("video") for t in TaskStore(state.store.dir(project_id)).load()}
        videos = [v for v in videos if v.id not in made]
    return {"videos": [v.public() for v in videos]}


@router.delete("/projects/{project_id}/videos/{video_id}")
def delete_video(project_id: int, video_id: str, state: AppState = STATE) -> dict[str, str]:
    """Delete a video file, only when no task uses it.

    Args:
        project_id: Id of the project.
        video_id: Id of the video.
        state: The shared state of the application.

    Returns:
        ``{deleted: video_id}``.
    """
    videos = _videos(state, project_id)
    _find(videos, video_id)
    if any(j.kind == "video_task" for j in state.jobs.active(project_id)):
        raise ApiError(
            409,
            "video_task_running",
            "A task is being made from a video: wait for it to finish, then delete.",
        )
    tasks = TaskStore(state.store.dir(project_id))
    with tasks.locked():
        if not videos.drop_if_unused(video_id, tasks.load()):
            raise ApiError(409, "video_in_use", "A task uses this video: delete the task first.")
    return {"deleted": video_id}


@router.get("/projects/{project_id}/videos/{video_id}/frame")
def video_frame(
    project_id: int,
    video_id: str,
    n: Annotated[int, Query(ge=0)],
    w: Annotated[int, Query(ge=16, le=4096)] = 320,
    state: AppState = STATE,
) -> Response:
    """JPEG of one frame (preview strip).

    Args:
        project_id: Id of the project.
        video_id: Id of the video.
        n: Frame number (0-based).
        w: Width of the image, in pixels.
        state: The shared state of the application.

    Returns:
        The frame as a JPEG.
    """
    videos = _videos(state, project_id)
    info = _find(videos, video_id)
    if n >= info.frames:
        raise ApiError(
            400,
            "frame_out_of_range",
            f"The video has {info.frames} frames (0 to {info.frames - 1}).",
            frames=info.frames,
        )
    try:
        data = frame_jpeg(videos.file(info), n, w)
    except ValueError as exc:
        raise bad_request(exc) from None
    return Response(data, media_type="image/jpeg")


@router.post("/projects/{project_id}/videos/{video_id}/plan")
def video_plan(project_id: int, video_id: str, body: Selection, state: AppState = STATE) -> dict[str, int]:
    """How many frames a selection gives (no extraction).

    Args:
        project_id: Id of the project.
        video_id: Id of the video.
        body: The selection.
        state: The shared state of the application.

    Returns:
        ``{frames}``: how many frames the selection gives.

    Raises:
        ApiError: 422 ``video_step_and_seconds`` for ``step`` and ``every_seconds`` together.
    """
    _refuse_both_steps(body)
    info = _find(_videos(state, project_id), video_id)
    return plan(*_select(info, body))


def _video_task_job(
    state: AppState,
    project_id: int,
    videos: VideoStore,
    info: VideoInfo,
    manifest: Manifest,
    tasks: TaskStore,
    frames_range: tuple[int, int, int],
    size: int | None,
    task_name: str | None,
    stem: str,
    planned: int,
    token: str,
    skip_similar: bool,
    progress: Progress,
) -> dict[str, Any]:
    """Body of the ``video_task`` job: extract the frames, ingest them and create the task.

    ``token`` names the extraction and goes into the ids of its frames, so a job a stop of the app cut and
    the next start queued again (#3436) takes the frames it had stored instead of storing them twice, and
    returns the task it had created instead of creating a second one.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        videos: The video store of the project.
        info: The video.
        manifest: The image manifest of the project.
        tasks: The task store of the project.
        frames_range: ``(start, stop, step)``: first frame, last frame and the gap between frames taken.
        size: Images per job of the new task (the default when ``None``).
        task_name: Name of the task (the video name when ``None``).
        stem: Name of the video without extension, used in the image names.
        planned: How many frames the selection should give.
        token: Name of the extraction, kept when a restart queues it again.
        skip_similar: Leave out the frames nearly equal to the last frame taken; the task source lists them
            (``skipped``).
        progress: Where the job reports its progress.

    Returns:
        ``{task, frames, planned, stopped_early, step, skipped}`` (``skipped``: how many frames were left out
        as nearly equal).

    Raises:
        CodedError: No frame could be read from the video.
    """
    start, stop, step = frames_range
    temp = videos.folder / f".frames-{uuid.uuid4().hex}"
    temp.mkdir(parents=True)
    try:
        skipped: list[int] | None = [] if skip_similar else None
        frames = extract_frames(videos.file(info), start, stop, step, temp, progress, skipped)
        if not frames:
            raise CodedError("video_no_frame", "No frame could be read from the video.")
        real_stop = frames[-1][0]  # the file may end before the planned last frame
        with tasks.locked():  # ingest and registration are atomic
            tasks.ensure()
            items = [
                (f"{stem}/frame_{index:06d}.jpg", path, info.id, index, index / info.fps)
                for index, path in frames
            ]
            ids = ingest_frames(manifest, items, progress, salt=token, reuse=True)
            source = {"video": info.id, "start": start, "stop": real_stop, "step": step, "fps": info.fps}
            if skipped:
                source["skipped"] = skipped
            task = _earlier_task(tasks, ids, info.id)
            if task is None:
                try:
                    task = tasks.create(task_name or stem[:100], size, ids, source=source)
                except Exception:
                    manifest.delete(ids)
                    raise
        return {
            "task": task_for_ui(state, project_id, task),
            "frames": len(ids),
            "planned": planned,
            "stopped_early": len(ids) + len(skipped or ()) < planned,
            "step": step,
            "skipped": len(skipped or ()),
        }
    finally:
        shutil.rmtree(temp, ignore_errors=True)


def _earlier_task(tasks: TaskStore, ids: list[str], video: str) -> ImageTask | None:
    """The task an earlier attempt of the same extraction created before a stop cut its job (#3436).

    Frames that attempt stored without making its task were put in a plain task by the next reading of the
    tasks (images in no task are); they are taken out of it, so the extraction makes its own task with them.

    Args:
        tasks: The task store of the project (its lock held).
        ids: The ids of the frames, unique to the extraction.
        video: Id of the video.

    Returns:
        The task of the video that holds the frames, or None when the extraction still has to make it.
    """
    held = tasks.task_of(ids[0], registering=ids)
    if held is not None and (held.source or {}).get("video") == video:
        return held
    if held is not None:
        tasks.remove_images(ids)
    return None


@router.post("/projects/{project_id}/tasks/from-video")
def task_from_video(project_id: int, body: VideoTask, state: AppState = STATE) -> dict[str, Any]:
    """Create a (closed) task with the selected frames of a video, as a background job.

    Args:
        project_id: Id of the project.
        body: The video, the selection, the task name and the job size.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is read from the job when it finishes.

    Raises:
        ApiError: 422 ``video_step_and_seconds`` for ``step`` and ``every_seconds`` together.
    """
    _refuse_both_steps(body)
    return _queue_video_task(state, project_id, body).as_dict()


def _queue_video_task(state: AppState, project_id: int, body: VideoTask, token: str = "") -> Job:
    """Check a video task request and queue its extraction on the processor lane.

    Args:
        project_id: Id of the project.
        body: The video, the selection, the task name and the job size.
        state: The shared state of the application.
        token: Name of the extraction (:func:`_video_task_job`): the saved one when a restart queues it
            again, a new one otherwise.

    Returns:
        The queued job; its ``params`` hold the request, so a restart can queue it again.
    """
    videos = _videos(state, project_id)
    info = _find(videos, body.video)
    start, stop, step = _select(info, body)
    try:
        size = check_job_size(body.job_size)
        task_name = clean_name(body.name) if body.name and body.name.strip() else None
    except ValueError as exc:
        raise bad_request(exc) from None
    manifest = state.manifest(project_id)
    tasks = TaskStore(state.store.dir(project_id))
    planned = plan(start, stop, step)["frames"]
    try:
        check_extraction(info, planned, videos.folder)
    except ValueError as exc:
        raise bad_request(exc) from None
    stem = (Path(info.name).stem or "video").replace("/", "_").replace("\\", "_")
    token = token or uuid.uuid4().hex
    job = partial(
        _video_task_job,
        state,
        project_id,
        videos,
        info,
        manifest,
        tasks,
        (start, stop, step),
        size,
        task_name,
        stem,
        planned,
        token,
        body.skip_similar,
    )
    params = {"video": body.video, "request": body.model_dump(), "token": token}
    return state.jobs.submit(project_id, "video_task", job, params, device=CPU)


def restore_video_task(state: AppState, entry: dict[str, Any]) -> None:
    """Queue again a video extraction saved in ``queue.json`` (skipped, and logged, when it cannot run).

    Args:
        state: The shared state of the application.
        entry: The saved queue entry (``project_id`` and ``params`` with the request).
    """
    project_id = int(entry.get("project_id", 0))
    params = entry.get("params")
    params = params if isinstance(params, dict) else {}
    try:
        body = VideoTask.model_validate(params.get("request"))
        _queue_video_task(state, project_id, body, str(params.get("token") or ""))
    except (ApiError, CodedError, HTTPException, ValidationError) as exc:
        LOG.info("The saved video task of project %s was dropped: %s", project_id, exc)
