"""HTTP API of the tracks of the boxes of a video (#4362, as tracks_api.py of Continuous Learning).

``GET /projects/{id}/videos/{video_id}/tracks`` sums up the tracks of a video (class, frame numbers of the
keyframes, interpolated boxes) with the number a new track takes; ``POST .../tracks/{track}/interpolate``
fills the frames between the keyframes of a track with interpolated boxes
(:mod:`activelabel.annotations.tracks`); ``POST .../tracks/{track}/follow`` follows the box of a keyframe
through the next or the previous frames (:mod:`activelabel.annotations.follow`, #4497). All can be
narrowed to the frames of a task or a job (``task``, ``job``), the queue of the annotator. A box gets or
leaves a track, and is confirmed (``interpolated: false``), through ``PUT .../images/{image_id}/labels``.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Path, Query
from pydantic import Field

from activelabel.annotations import follow, tracks
from activelabel.core.errors import CodedError
from activelabel.images.manifest import frames_of as ordered_frames
from activelabel.labels.model import load_annotations_readonly
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import bad_request
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
PATH = "/projects/{project_id}/videos/{video_id}/tracks"
TRACK_MAX = (
    2**53 - 1
)  # the largest whole number the browser keeps exactly (numbers made here: above CVAT ids)

VideoId = Annotated[str, Path(min_length=1, max_length=200)]
TrackNumber = Annotated[int, Path(ge=1, le=TRACK_MAX)]


class ScopeBody(Body):
    """Body of POST ``.../tracks/{track}/interpolate``: only the frames of this task or job, when given."""

    task: int | None = None
    job: int | None = None


class FollowBody(ScopeBody):
    """Body of POST ``.../tracks/{track}/follow``: the keyframe, the way and the most frames.

    Attributes:
        image_id: The frame whose box of the track is followed (a keyframe).
        direction: ``forward`` (the next frames) or ``backward`` (the previous ones).
        frames: The most frames after the keyframe.
    """

    image_id: str = Field(min_length=1, max_length=64)
    direction: Literal["forward", "backward"] = "forward"
    frames: int = Field(follow.FRAMES_DEFAULT, ge=1, le=follow.FRAMES_MAX)


def frames_of(state: AppState, project_id: int, video: str, task: int | None, job: int | None) -> list[str]:
    """The active frames of a video in order, narrowed to a task or a job when asked.

    Args:
        state: the shared state of the application.
        project_id: id of the project.
        video: the id of the video.
        task: a task, or None.
        job: a job, or None.

    Returns:
        The image ids in the order of the frame ruler.
    """
    scope = {k: v for k, v in (("task", task), ("job", job)) if v is not None}
    kept = set(filtered_ids(state, project_id, scope)) if scope else None
    return ordered_frames(state.manifest(project_id).active_readonly(), video, kept)


@router.get(PATH)
def get_tracks(
    project_id: int,
    video_id: VideoId,
    task: int | None = Query(None),
    job: int | None = Query(None),
    state: AppState = STATE,
) -> dict[str, Any]:
    """Sum up the tracks of the boxes of a video.

    Args:
        project_id: Id of the project.
        video_id: The video.
        task: Only the frames of this task, when given.
        job: Only the frames of this job, when given.
        state: The shared state of the application.

    Returns:
        ``{tracks: [{track, label, keyframes, filled}], next_track}``; ``next_track`` is one more than the
        highest track made here in the project, above every CVAT id (:func:`tracks.next_track`), so a new
        track never takes the number of another video's track nor of a CVAT track (#4424).
    """
    state.project(project_id)
    order = frames_of(state, project_id, video_id, task, job)
    found = load_annotations_readonly(state.store.dir(project_id))
    images = found.images if found else {}
    frames = {r.id: r.frame or 0 for r in state.manifest(project_id).active_readonly() if r.video == video_id}
    return {
        "tracks": [
            {"track": s.track, "label": s.label, "keyframes": list(s.keyframes), "filled": s.filled}
            for s in tracks.summaries(order, images, frames)
        ],
        "next_track": tracks.next_track(images),
    }


@router.post(PATH + "/{track}/interpolate")
def post_interpolate(
    project_id: int, video_id: VideoId, track: TrackNumber, body: ScopeBody, state: AppState = STATE
) -> dict[str, Any]:
    """Fill the frames between the keyframes of a track with interpolated boxes.

    Args:
        project_id: Id of the project (a detection).
        video_id: The video.
        track: The track.
        body: Only the frames of this task or job, when given.
        state: The shared state of the application.

    Returns:
        ``{filled, frames, skipped, ids, undo}``: the boxes put, the frames changed, the frames between
        keyframes left as they were, the ids of the frames changed and the token of
        ``POST /projects/{id}/labels/bulk/undo`` that puts them back ("" when nothing changed).

    Raises:
        ApiError: 400 ``tracks_need_boxes`` for a project that is not a detection.
    """
    state.project(project_id)
    order = frames_of(state, project_id, video_id, body.task, body.job)
    with state.labels_free(project_id):
        try:
            done = tracks.interpolate_track(state.store, project_id, order, track)
        except CodedError as exc:
            raise bad_request(exc) from None
    return {
        "filled": done.filled,
        "frames": done.frames,
        "skipped": done.skipped,
        "ids": list(done.ids),
        "undo": done.undo,
    }


@router.post(PATH + "/{track}/follow")
def post_follow(
    project_id: int, video_id: VideoId, track: TrackNumber, body: FollowBody, state: AppState = STATE
) -> dict[str, Any]:
    """Follow the box of a track from a keyframe through the next or the previous frames.

    Args:
        project_id: Id of the project (a detection).
        video_id: The video.
        track: The track.
        body: The keyframe, the way, the most frames, and the task or job of the queue.
        state: The shared state of the application.

    Returns:
        ``{filled, frames, skipped, lost, ids, undo}``: the frames reached that hold the box now, the
        frames changed, the frames reached that were left as they were (a suggestion to review), whether
        the box was lost before the last frame, the ids of the frames changed and the token of
        ``POST /projects/{id}/labels/bulk/undo`` ("" when nothing changed).

    Raises:
        ApiError: 400 ``tracks_need_boxes`` for a project that is not a detection, ``follow_needs_keyframe``
            when the frame has no box of a person of the track.
    """
    state.project(project_id)
    order = frames_of(state, project_id, video_id, body.task, body.job)
    records = {r.id: r for r in state.manifest(project_id).active_readonly() if r.video == video_id}
    request = (track, body.image_id, body.direction, body.frames)
    with state.labels_free(project_id):
        try:
            done = follow.follow_track(state.store, project_id, records, order, request)
        except CodedError as exc:
            raise bad_request(exc) from None
    return {
        "filled": done.filled,
        "frames": done.frames,
        "skipped": done.skipped,
        "lost": done.lost,
        "ids": list(done.ids),
        "undo": done.undo,
    }
