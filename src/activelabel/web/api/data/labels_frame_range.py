"""HTTP API of the class given to a range of frames of a video (#4361, as in Continuous Learning).

``POST /projects/{id}/labels/frame-range`` takes a video, the frames at both ends (image ids, in either
order) and a class, and gives that class to every active frame of the video between them, both included, in
the order of the frame ruler (frame number, then time, then id). Only frames without any label take it: a
frame that already has one (a class, or a suggestion still to review) keeps it. A frame of a dataset's test
part always has a label, so a range never changes what a model is measured on. The frames can be narrowed to
the queue of the annotator (``task`` and ``job``), so a video split over several tasks only changes the
frames on screen. The change goes through :func:`activelabel.annotations.bulk.bulk_set_class`: one write,
one safety copy and one undo.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import Field

from activelabel.annotations import bulk, edit
from activelabel.core.errors import CodedError
from activelabel.labels.model import load_annotations_readonly
from activelabel.labels.tasks import Task
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
ORIGIN = "frames"


class FrameRangeBody(Body):
    """Body of POST ``/projects/{id}/labels/frame-range``.

    Attributes:
        video: the video the frames come from.
        first: one end of the range (an image id).
        last: the other end (before or after ``first``).
        label: the class.
        task: only the frames of this task (the queue of the annotator), when given.
        job: only the frames of this job, when given.
    """

    video: str = Field(min_length=1, max_length=200)
    first: str = Field(min_length=1, max_length=64)
    last: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=200)
    task: int | None = None
    job: int | None = None


def frames_between(frames: list[str], first: str, last: str) -> list[str]:
    """The frames from one end to the other, both included, in the order of the video.

    Args:
        frames: the frames of the video in order.
        first: one end.
        last: the other end (before or after ``first``).

    Returns:
        The frames between them.

    Raises:
        ApiError: 400 ``frame_range_end`` when an end is not a frame of the video.
    """
    for end in (first, last):
        if end not in frames:
            raise ApiError(
                400, "frame_range_end", "An end of the range is not a frame of this video.", id=end
            )
    start, stop = sorted((frames.index(first), frames.index(last)))
    return frames[start : stop + 1]


def video_frames(state: AppState, project_id: int, body: FrameRangeBody) -> list[str]:
    """The active frames of the video in the order of the frame ruler, narrowed to the task or job when asked.

    Args:
        state: the shared state of the application.
        project_id: id of the project.
        body: the request (video, task, job).

    Returns:
        The image ids in order.
    """
    records = [r for r in state.manifest(project_id).active_readonly() if r.video == body.video]
    scope = {k: v for k, v in (("task", body.task), ("job", body.job)) if v is not None}
    if scope:
        kept = set(filtered_ids(state, project_id, scope))
        records = [r for r in records if r.id in kept]
    records.sort(key=lambda r: (r.frame or 0, r.time or 0.0, r.id))
    return [r.id for r in records]


@router.post("/projects/{project_id}/labels/frame-range")
def post_frame_range(project_id: int, body: FrameRangeBody, state: AppState = STATE) -> dict[str, Any]:
    """Give a class to the frames of a video from one frame to another that have no label yet.

    Args:
        project_id: Id of the project (a classification).
        body: The video, both ends, the class and the queue.
        state: The shared state of the application.

    Returns:
        ``{changed, labelled, revisions, undo, ids}``: the frames given the class (``ids``), those that kept
        the label they had, the new revisions and the token of the undo (``""`` when nothing changed).

    Raises:
        ApiError: 400 ``frame_range_classification`` for a project of another type, 400 ``frame_range_end``
            when an end is not a frame of the video, 409 ``classes_new`` or ``bulk_conflicts`` (nothing
            written: a frame was labelled meanwhile).
    """
    project = state.project(project_id)
    if project.task is not Task.CLASSIFICATION:
        raise ApiError(
            400, "frame_range_classification", "A range of frames takes a class of the whole image."
        )
    chosen = frames_between(video_frames(state, project_id, body), body.first, body.last)
    with state.labels_free(project_id):
        found = load_annotations_readonly(state.store.dir(project_id))
        images = found.images if found else {}
        free = [i for i in chosen if not images.get(i)]
        empty = edit.revision([])
        try:
            result = bulk.bulk_set_class(
                state.store,
                project_id,
                free,
                body.label.strip(),
                bulk.REPLACE,
                {i: empty for i in free},
                origin=ORIGIN,
            )
        except CodedError as exc:
            raise bad_request(exc) from None
    return {
        "changed": result.changed,
        "labelled": len(chosen) - len(free),
        "revisions": result.revisions,
        "undo": result.undo,
        "ids": sorted(result.revisions),
    }
