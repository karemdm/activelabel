"""HTTP API of the curation of video frames per video and per clip (#628, see docs/VIDEO.md)."""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Annotated, Any

import numpy as np
from fastapi import APIRouter, Query
from pydantic import Field

from activelabel.core.constants import ACTIVE, DATASET_STEPS, PROGRESS_STEPS
from activelabel.core.errors import CodedError
from activelabel.curation.uniqueness.scores import UniquenessStore
from activelabel.fiftyone_bridge import app, push
from activelabel.images import video_clips
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.images.video import VideoStore
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import load_annotations, load_annotations_readonly
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError, need_fiftyone
from activelabel.web.core.fiftyone_follow import follow_images
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project

router = APIRouter(prefix="/api")
Distance = Annotated[float | None, Query(gt=0, le=1)]


class Restore(Body):
    """Body of POST /projects/{id}/curation/video/{video}/restore."""

    clip: int | None = Field(None, ge=0)
    distance: float | None = Field(None, gt=0, le=1)
    apply: bool = False


class OpenVideos(Body):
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
    frames = video_clips.group_by_video(state.manifest(project_id).all_readonly()).get(video_id)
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
        Without a video ``scored`` is false and nothing else is read.
    """
    groups = video_clips.group_by_video(state.manifest(project_id).all_readonly())  # only read (#2142)
    if not groups:  # no video: nothing else to read (the Gallery asks on every opening)
        return {"videos": [], "scored": False}
    vectors, scores = _signals(state, project_id)
    annotations = load_annotations_readonly(state.store.dir(project_id))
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


@router.post("/projects/{project_id}/curation/video/{video_id}/restore")
def restore_video(project_id: int, video_id: str, body: Restore, state: AppState = STATE) -> dict[str, Any]:
    """Bring back the frames that an earlier version excluded by thinning (reason ``video_thin``).

    Never touches frames excluded for another reason. Without ``apply`` nothing changes: ``count`` says how
    many frames would come back.

    Args:
        project_id: Id of the project.
        video_id: Id of the video.
        body: ``clip`` (None: every clip), ``distance`` (as in the overview) and ``apply``.
        state: The shared state of the application.

    Returns:
        ``{count, changed}``: the frames that can be restored, and how many changed status (0 without
        ``apply``).

    Raises:
        ApiError: 404 ``video_not_found``, 404 ``video_clip_not_found`` for a clip the video does not have.
    """
    frames = _video_frames(state, project_id, video_id)
    vectors, _ = _signals(state, project_id)
    _, _, clips = video_clips.clips_of(frames, vectors, body.distance)
    if body.clip is not None and body.clip >= len(clips):
        raise ApiError(404, "video_clip_not_found", "This clip does not exist.", clip=body.clip)
    back = video_clips.thinned(frames, clips, body.clip)
    changed = state.manifest(project_id).set_status(back, ACTIVE) if body.apply else 0
    if changed:
        follow_images(state, project_id)  # an open FiftyOne shows them active again at once (#1828)
    return {"count": len(back), "changed": changed}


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
    frames = push.sync_dataset(
        project,
        manifest,
        annotations,
        on_progress=progress.share(0, DATASET_STEPS, "Preparing the FiftyOne dataset"),
    )
    videos = push.publish_videos(frames, manifest, annotations)  # built by the sync: only loaded
    if videos is None:
        raise CodedError("video_dataset_missing", "No stored video has frames in this project.")
    progress.update(done=DATASET_STEPS + 5, message="Opening the FiftyOne App")
    url = app.launch_app(videos, view)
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
        The queued job (id and state), or the same one already queued or running; its result is
        ``{url, view, step}``.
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
    params = {"videos": True, "view": body.view if body else None}
    return state.jobs.submit_once(project_id, "fiftyone", job, params).as_dict()
