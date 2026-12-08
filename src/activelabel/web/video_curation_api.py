"""HTTP API of the curation of video frames per video and per clip (#628, see docs/VIDEO.md)."""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Annotated, Any

import numpy as np
from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field

from activelabel import fiftyone_bridge
from activelabel.core.constants import ACTIVE, DATASET_STEPS, EXCLUDED, PROGRESS_STEPS
from activelabel.core.errors import CodedError
from activelabel.curation import video_clips
from activelabel.curation.similarity import SimilarityStore
from activelabel.curation.uniqueness import UniquenessStore
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.video import VideoStore
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import load_annotations
from activelabel.web.errors import ApiError, need_fiftyone
from activelabel.web.state import AppState, get_state
from activelabel.workspace.projects import Project

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
Distance = Annotated[float | None, Query(gt=0, le=1)]


class Thin(BaseModel):
    """Body of POST /projects/{id}/curation/video/{video}/thin."""

    every: int = Field(2, ge=1, le=video_clips.MAX_EVERY)
    clip: int | None = Field(None, ge=0)
    pick: str = Field("step", pattern="^(step|unique)$")
    distance: float | None = Field(None, gt=0, le=1)
    apply: bool = False
    restore: bool = False


class OpenVideos(BaseModel):
    """Body of POST /projects/{id}/curation/video/fiftyone."""

    # a saved view of the video dataset (docs/VIDEO.md); None: the whole dataset
    view: str | None = Field(None, max_length=300)


def _signals(state: AppState, project_id: int) -> tuple[dict[str, np.ndarray], dict[str, float]]:
    """The embeddings of the similarity map and the uniqueness scores, by image id (empty when not computed).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``(vectors, scores)``.
    """
    folder = state.store.dir(project_id)
    saved = SimilarityStore(folder).load_map_vectors()
    vectors = {} if saved is None else dict(zip(saved[0], saved[1], strict=True))
    scores = UniquenessStore(folder).read().get("scores")
    return vectors, scores if isinstance(scores, dict) else {}


def _video_frames(state: AppState, project_id: int, video_id: str) -> list[ImageRecord]:
    """The frames of one video in order.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        video_id: Id of the video.

    Returns:
        Its frames, any status.

    Raises:
        ApiError: 404 ``video_not_found`` when no image comes from that video.
    """
    frames = video_clips.group_by_video(state.manifest(project_id).all()).get(video_id)
    if not frames:
        raise ApiError(404, "video_not_found", "This video does not exist.")
    return frames


def _name(videos: VideoStore, video_id: str) -> tuple[str, float | None]:
    """Name and frame rate of a video (the id and None for one the store does not know).

    Args:
        videos: The project's video store.
        video_id: Id of the video.

    Returns:
        ``(name, fps)``.
    """
    try:
        info = videos.get(video_id)
    except KeyError:
        return video_id, None
    return info.name, info.fps


@router.get("/projects/{project_id}/curation/video")
def video_overview(project_id: int, distance: Distance = None, state: AppState = STATE) -> dict[str, Any]:
    """Every video of the project with its clips and counts (no per-frame rows).

    Args:
        project_id: Id of the project.
        distance: Distance between consecutive frames above which a clip ends (default: of the signal).
        state: The shared state of the application.

    Returns:
        ``{videos, scored}``; each video has ``id``, ``name``, ``fps``, ``frames``, ``active``, ``excluded``,
        ``near_duplicates``, ``uniqueness``, ``basis``, ``distance``, ``clips`` and ``objects`` (the clips
        with objects of each class, :meth:`video_clips.ObjectClip.row`, with the ids of their frames).
    """
    groups = video_clips.group_by_video(state.manifest(project_id).all())
    vectors, scores = _signals(state, project_id)
    annotations = load_annotations(state.store.dir(project_id))
    labels = annotations.images if annotations else {}
    store = VideoStore(state.store.dir(project_id))
    videos = []
    for video_id, frames in groups.items():
        info = video_clips.analyse(frames, vectors, scores, distance)
        info.pop("frames")
        name, fps = _name(store, video_id)
        objects = [clip.row() for clip in video_clips.object_clips(frames, labels)]
        videos.append(
            {"id": video_id, "name": name, "fps": fps, "frames": len(frames), **info, "objects": objects}
        )
    return {"videos": videos, "scored": bool(scores)}


@router.get("/projects/{project_id}/curation/video/{video_id}")
def video_timeline(
    project_id: int, video_id: str, distance: Distance = None, state: AppState = STATE
) -> dict[str, Any]:
    """One video with its timeline: a row per frame with its clip, uniqueness and issues.

    Args:
        project_id: Id of the project.
        video_id: Id of the video.
        distance: As in the overview.
        state: The shared state of the application.

    Returns:
        The video as in the overview plus ``frames``.
    """
    frames = _video_frames(state, project_id, video_id)
    vectors, scores = _signals(state, project_id)
    name, fps = _name(VideoStore(state.store.dir(project_id)), video_id)
    info = video_clips.analyse(frames, vectors, scores, distance)
    return {"id": video_id, "name": name, "fps": fps, "frames_total": len(frames), **info}


@router.post("/projects/{project_id}/curation/video/{video_id}/thin")
def thin_video(project_id: int, video_id: str, body: Thin, state: AppState = STATE) -> dict[str, Any]:
    """Thin a clip (or every clip of the video) or bring back the frames thinning left out.

    Thinning keeps one active frame in every ``every`` of each clip (the first, or the most unique of each
    block with ``pick="unique"``) and excludes the others with the reason ``video_thin``. Without ``apply``
    nothing changes: the counts say what would. ``restore`` brings back, instead, the frames that thinning
    excluded (never those excluded for another reason).

    Args:
        project_id: Id of the project.
        video_id: Id of the video.
        body: ``every``, ``clip`` (None: every clip), ``pick``, ``distance``, ``apply``, ``restore``.
        state: The shared state of the application.

    Returns:
        ``{keep, drop, changed}`` (counts; ``changed`` is how many frames changed status, 0 without
        ``apply``).

    Raises:
        ApiError: 404 ``video_not_found``, 404 ``video_clip_not_found`` for a clip the video does not have.
    """
    manifest = state.manifest(project_id)
    frames = _video_frames(state, project_id, video_id)
    vectors, scores = _signals(state, project_id)
    _, _, clips = video_clips.clips_of(frames, vectors, body.distance)
    if body.clip is not None and body.clip >= len(clips):
        raise ApiError(404, "video_clip_not_found", "This clip does not exist.", clip=body.clip)
    if body.restore:
        back = video_clips.thinned(frames, clips, body.clip)
        changed = manifest.set_status(back, ACTIVE) if body.apply else 0
        return {"keep": len(back), "drop": 0, "changed": changed}
    keep, drop = video_clips.plan_thin(frames, clips, scores, body.every, body.clip, body.pick)
    changed = manifest.set_status(drop, EXCLUDED, video_clips.THIN_REASON) if body.apply else 0
    return {"keep": len(keep), "drop": len(drop), "changed": changed}


def _open_videos_job(
    project: Project, manifest: Manifest, project_dir: Path, view: str | None, progress: Progress
) -> dict[str, Any]:
    """Body of the ``fiftyone`` job of the videos: refresh both datasets and open the App on the video one.

    Args:
        project: The project.
        manifest: Its images.
        project_dir: Its folder.
        view: Saved view of the video dataset to open (``video - frames``, ``video - clips with objects``,
            ``video - clips - <class>``); None or an unknown name opens the whole dataset.
        progress: Where the job reports its progress.

    Returns:
        ``{url, view, step}``: the address of the App and the view opened.

    Raises:
        CodedError: ``video_dataset_missing`` when no stored video has frames in the project.
    """
    progress.update(done=0, total=PROGRESS_STEPS, message="Preparing the FiftyOne dataset")
    annotations = load_annotations(project_dir)
    frames = fiftyone_bridge.sync_dataset(
        project,
        manifest,
        annotations,
        on_progress=progress.share(0, DATASET_STEPS, "Preparing the FiftyOne dataset"),
    )
    videos = fiftyone_bridge.publish_videos(frames, manifest, annotations)  # built by the sync: only loaded
    if videos is None:
        raise CodedError("video_dataset_missing", "No stored video has frames in this project.")
    progress.update(done=DATASET_STEPS + 5, message="Opening the FiftyOne App")
    url = fiftyone_bridge.launch_app(videos, view)
    progress.update(done=PROGRESS_STEPS)
    return {"url": url, "view": view or "", "step": "curation"}


@router.post("/projects/{project_id}/curation/video/fiftyone")
def open_videos(project_id: int, body: OpenVideos | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Open the videos of the project in the FiftyOne App (job), for its video views (docs/VIDEO.md).

    Args:
        project_id: Id of the project.
        body: The saved view of the video dataset to open.
        state: The shared state of the application.

    Returns:
        The queued job (id and state); its result is ``{url, view, step}``.
    """
    project = state.project(project_id)
    need_fiftyone()
    job = partial(
        _open_videos_job,
        project,
        state.manifest(project_id),
        state.store.dir(project_id),
        body.view if body else None,
    )
    return state.jobs.submit(project_id, "fiftyone", job).as_dict()
