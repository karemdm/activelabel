"""HTTP API of the masks from boxes (SAM 2.1, #626): outlines suggested for the boxes of segmentation.

On images, or propagated through the frames of a video.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.images.video import MAX_TASK_FRAMES
from activelabel.labels.tasks import Task
from activelabel.training.environment import devices
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.inference import box_masks
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import Project

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class StartBody(Body):
    """Body of POST /projects/{id}/box-masks.

    Attributes:
        task: The task whose images with boxes to segment are chosen (every image of the project when neither
            ``task`` nor ``images`` is given).
        images: These images instead of a task (those without a box to segment are left out).
        model: The SAM model (a key of ``box_masks.MODELS``).
        device: Where the network runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).
        video: Propagate the boxes of the key frames through the frames of ``task`` (made from a video).
        first: For a video, the position in the task (1-based) of the first frame of the range.
        frames: For a video, the most frames the range takes.
    """

    task: int | None = None
    images: list[str] | None = None
    model: str = box_masks.DEFAULT
    device: str = "auto"
    video: bool = False
    first: int = Field(1, ge=1)
    frames: int = Field(box_masks.VIDEO_FRAMES, ge=1, le=MAX_TASK_FRAMES)


def _segmentation(state: AppState, project_id: int) -> Project:
    """The project, which must be a segmentation project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The project.

    Raises:
        ApiError: 400 ``box_masks_needs_segmentation`` for a project of another type.
    """
    project = state.project(project_id)
    if project.task is not Task.SEGMENTATION:
        raise ApiError(
            400, "box_masks_needs_segmentation", "Masks from boxes are made in a segmentation project only."
        )
    return project


@router.get("/projects/{project_id}/box-masks")
def overview(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """What the masks from boxes need and where they stand: models, tasks, packages and the last job.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{models, default_model, tasks, packages, missing, install_needed, devices, video_frames, max_frames,
        job}``: ``tasks`` the images and boxes to segment per task (and whether it was made from a video),
        ``video_frames`` and ``max_frames`` the default and the largest range of a video, ``missing`` the
        packages the training environment lacks (all of them before it exists: the interface confirms their
        installation), ``job`` the last job (``{}`` before the first one).
    """
    _segmentation(state, project_id)
    project_dir = state.store.dir(project_id)
    env = TrainingEnvironment(state.settings.workspace)
    missing = env.missing(box_masks.PACKAGES) if env.exists() else list(box_masks.PACKAGES)
    return {
        "models": box_masks.listing(),
        "default_model": box_masks.DEFAULT,
        "tasks": box_masks.task_counts(project_dir),
        "packages": list(box_masks.PACKAGES),
        "missing": missing,
        "install_needed": bool(missing),
        "devices": devices.available(env),
        "video_frames": box_masks.VIDEO_FRAMES,
        "max_frames": MAX_TASK_FRAMES,
        "job": box_masks.current(state.runner, project_dir),
    }


@router.post("/projects/{project_id}/box-masks")
def start(project_id: int, body: StartBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue the masks of the boxes of a task's images (or of some images) in the global queue.

    Args:
        project_id: Id of the project.
        body: The task or the images, the SAM model and the device.
        state: The shared state of the application.

    Returns:
        The state of the job, queued.

    Raises:
        ApiError: 400 ``box_masks_needs_segmentation`` for a project of another type, 409
            ``box_masks_running`` while a job is queued or running, 404 ``task_not_found``, 400
            ``no_boxes_to_segment`` when no chosen image (no frame of the range) has a box without an outline,
            400 ``task_not_video`` for a video job on a task not made from a video (or without a task), 400
            ``sam_model_unknown`` and 400 for a device this computer does not have.
    """
    project = _segmentation(state, project_id)
    project_dir = state.store.dir(project_id)
    if box_masks.current(state.runner, project_dir).get("status") in box_masks.ACTIVE:
        raise ApiError(409, "box_masks_running", "Masks are already being made from the boxes.")
    try:
        box_masks.get_model(body.model)
        device = devices.check_here(body.device, state.settings.workspace)
    except (devices.DeviceError, CodedError) as exc:
        raise bad_request(exc) from None
    if body.video:
        return _start_video(state, project, body, device)
    try:
        images = box_masks.targets(project_dir, body.task if body.images is None else None)
    except CodedError as exc:
        raise ApiError(404, exc.code, str(exc), **exc.params) from None
    if body.images is not None:
        chosen = set(body.images)
        images = [i for i in images if i in chosen]
    if not images:
        raise ApiError(400, "no_boxes_to_segment", "No chosen image has a box without a mask.")
    with state.starting(project.id):  # a write of the project waits or is waited for
        return box_masks.start(state.runner, project, project_dir, images, body.task, body.model, device)


def _start_video(state: AppState, project: Project, body: StartBody, device: str) -> dict[str, Any]:
    """Queue the propagation of the boxes of a range of a video's frames.

    Args:
        state: The shared state of the application.
        project: The project (a segmentation project).
        body: The task, the range, the SAM model.
        device: The device, checked.

    Returns:
        The state of the job, queued.

    Raises:
        ApiError: 404 ``task_not_found``, 400 ``task_not_video`` and 400 ``no_boxes_to_segment``.
    """
    project_dir = state.store.dir(project.id)
    if body.task is None:
        raise ApiError(400, "task_not_video", "Choose the task made from a video.")
    try:
        frames = box_masks.video_frames(project_dir, body.task, body.first, body.frames)
    except CodedError as exc:
        raise ApiError(
            404 if exc.code == "task_not_found" else 400, exc.code, str(exc), **exc.params
        ) from None
    if not box_masks.video_items(project_dir, frames):
        raise ApiError(400, "no_boxes_to_segment", "No frame of the range has a box without a mask.")
    with state.starting(project.id):  # a write of the project waits or is waited for
        return box_masks.start(
            state.runner, project, project_dir, frames, body.task, body.model, device, video=True
        )


@router.post("/projects/{project_id}/box-masks/cancel")
def cancel(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a queued or running job (nothing is written).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state of the job.
    """
    state.project(project_id)
    return box_masks.cancel(state.runner, project_id, state.store.dir(project_id))
