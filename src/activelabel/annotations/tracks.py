"""Tracks of the boxes of a video: what they hold, and the boxes interpolation fills between keyframes.

Ported from ``labeling/boxes/tracks.py`` of Continuous Learning. A track is the number the boxes of one object
carry on the frames of one video (:attr:`activelabel.labels.model.Label.track`: the id of a CVAT track, or one
given here, above every CVAT id: :func:`next_track`). The frames of a video are its active images in the order
of the frame ruler (frame number, then time, then id), narrowed to a task or a job when asked. A keyframe of a
track is a box of that track that is not ``interpolated``. Between two consecutive keyframes of the same
class, each frame in between gets one box whose ``[x, y, width, height]`` moves linearly with the place of the
frame, marked ``interpolated``: it does not teach until a person moves, resizes, reclassifies or confirms it
(:func:`activelabel.labels.provenance.teaches`). It is the rule CVAT follows for the rectangles of a track
(``sync/cvat/tracks.py``), so a box filled here is the box CVAT shows on that frame and sending it creates no
keyframe. Nothing is filled before the first keyframe or after the last one, nor between keyframes of
different classes.

Filling a track again first takes away the interpolated boxes it has on every frame, so moving, deleting or
adding a keyframe and filling again gives the boxes of the keyframes now. A frame with a suggestion still to
review is left as it is, and the boxes of a person are never touched. The frames are written together with
:func:`activelabel.annotations.edit.save_many_image_labels` after one safety copy.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from itertools import pairwise

from activelabel.annotations import bulk, edit
from activelabel.core.errors import CodedError
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label, annotations_lock, has_pending, load_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore

VIA = "interpolate"  # how the labels interpolation wrote are kept in their history
DIGITS = 6  # coordinates are rounded to 1e-6, as the boxes drawn
CVAT_ID_MAX = 2**31 - 1  # a CVAT id fits a signed 32-bit integer

Fill = tuple[str, list[float]]  # the class and the box interpolation gives a frame


@dataclass(frozen=True)
class TrackSummary:
    """What one track of a video holds.

    Attributes:
        track: the track number.
        label: the class of its first keyframe (of its first interpolated box when it has no keyframe).
        keyframes: the frame numbers of its keyframes, in order.
        filled: the number of its interpolated boxes.
    """

    track: int
    label: str
    keyframes: tuple[int, ...]
    filled: int


@dataclass(frozen=True)
class TrackFill:
    """What filling a track did.

    Attributes:
        filled: the interpolated boxes written.
        frames: the frames whose labels changed (filled, or an old interpolated box taken away).
        skipped: the frames between keyframes left as they were (a suggestion to review, or a save refused).
        ids: the frames whose labels changed, in the order of the video.
        undo: the token that puts those frames back in one step (``POST .../labels/bulk/undo``); empty
            when nothing changed.
    """

    filled: int
    frames: int
    skipped: int
    ids: tuple[str, ...] = ()
    undo: str = ""


def video_frames(records: Sequence[ImageRecord], video: str, kept: set[str] | None = None) -> list[str]:
    """The frames of a video in the order of the frame ruler.

    Args:
        records: the active images of the project.
        video: the id of the video.
        kept: only these images (a task or a job), or None for all.

    Returns:
        The image ids of its frames; empty for a video none of the images comes from.
    """
    found = [r for r in records if r.video == video and (kept is None or r.id in kept)]
    found.sort(key=lambda r: (r.frame or 0, r.time or 0.0, r.id))
    return [r.id for r in found]


def between(first: Sequence[float], second: Sequence[float], share: float) -> list[float]:
    """The box at a share of the way from one box to another.

    Args:
        first: ``[x, y, width, height]`` of the keyframe before.
        second: the same of the keyframe after.
        share: how far between them, from 0 (at ``first``) to 1 (at ``second``).

    Returns:
        The box, each value moved linearly and rounded to 1e-6.
    """
    return [round(a + (b - a) * share, DIGITS) for a, b in zip(first, second, strict=True)]


def _track_box(labels: Sequence[Label], track: int, interpolated: bool) -> Label | None:
    """The first box of a track on a frame, interpolated or not.

    Args:
        labels: the labels of the frame.
        track: the track.
        interpolated: True for an interpolated box, False for a keyframe.

    Returns:
        The box, or None when the frame has none.
    """
    return next(
        (
            lb
            for lb in labels
            if lb.bbox is not None and lb.track == track and bool(lb.interpolated) == interpolated
        ),
        None,
    )


def keyframes(order: Sequence[str], images: Mapping[str, list[Label]], track: int) -> list[tuple[int, Label]]:
    """The keyframes of a track: its first box that is not interpolated on each frame.

    Args:
        order: the frames of the video in order.
        images: the labels of each image (a frame without labels may be missing).
        track: the track.

    Returns:
        ``(place in order, box)`` of each keyframe, in order.
    """
    found = []
    for place, image_id in enumerate(order):
        box = _track_box(images.get(image_id, []), track, False)
        if box is not None:
            found.append((place, box))
    return found


def fill_plan(order: Sequence[str], images: Mapping[str, list[Label]], track: int) -> dict[str, Fill]:
    """The box interpolation puts on each frame between two consecutive keyframes of a track.

    Args:
        order: the frames of the video in order.
        images: the labels of each image.
        track: the track.

    Returns:
        The class and the box of each frame to fill, by image id; two keyframes of different classes leave
        the frames between them out.
    """
    plan: dict[str, Fill] = {}
    for (start, first), (end, second) in pairwise(keyframes(order, images, track)):
        if first.label != second.label or first.bbox is None or second.bbox is None:
            continue
        for place in range(start + 1, end):
            plan[order[place]] = (
                first.label,
                between(first.bbox, second.bbox, (place - start) / (end - start)),
            )
    return plan


def summaries(
    order: Sequence[str], images: Mapping[str, list[Label]], frames: Mapping[str, int]
) -> list[TrackSummary]:
    """Sum up the tracks of a video.

    Args:
        order: the frames of the video in order.
        images: the labels of each image.
        frames: the frame number of each image.

    Returns:
        The tracks, by number.
    """
    found: dict[int, tuple[str, list[int], int]] = {}
    for image_id in order:
        for lb in images.get(image_id, []):
            if lb.bbox is None or lb.track is None:
                continue
            label, keys, filled = found.get(lb.track, ("", [], 0))
            if lb.interpolated:
                found[lb.track] = (label or lb.label, keys, filled + 1)
            else:
                found[lb.track] = (label if keys else lb.label, [*keys, frames.get(image_id, 0)], filled)
    return [
        TrackSummary(track, label, tuple(keys), filled)
        for track, (label, keys, filled) in sorted(found.items())
    ]


def next_track(images: Mapping[str, list[Label]]) -> int:
    """The number a new track of the project takes: one more than the highest track made here.

    The numbers given here start above :data:`CVAT_ID_MAX`, so a track made here is never taken for a CVAT
    track, not even one created in CVAT before the next synchronization (#4424); the push then gives its
    boxes the id CVAT gave the track.

    Args:
        images: the labels of each image of the project.

    Returns:
        The number (``CVAT_ID_MAX + 1`` for a project without tracks made here).
    """
    made = (lb.track or 0 for labels in images.values() for lb in labels if (lb.track or 0) > CVAT_ID_MAX)
    return 1 + max(made, default=CVAT_ID_MAX)


def with_fill(current: list[Label], track: int, fill: Fill | None) -> list[Label] | None:
    """The labels of a frame with the interpolated boxes of a track taken away and the new one put in.

    Args:
        current: the labels of the frame.
        track: the track.
        fill: the class and the box to put, or None for none.

    Returns:
        The new labels, or None when the frame stays as it is (it has a keyframe of the track, a suggestion
        to review, or nothing to change).
    """
    if has_pending(current) or _track_box(current, track, False) is not None:
        return None
    kept = [lb for lb in current if not (lb.track == track and lb.interpolated)]
    if fill is None and len(kept) == len(current):
        return None
    if fill is not None:
        kept.append(Label(fill[0], bbox=fill[1], track=track, interpolated=True))
    return None if kept == current else kept


def interpolate_track(store: ProjectStore, project_id: int, order: list[str], track: int) -> TrackFill:
    """Fill the frames between the keyframes of a track with interpolated boxes (see the module).

    Args:
        store: the project store.
        project_id: id of the project (detection).
        order: the frames of the video in order (see :func:`video_frames`).
        track: the track.

    Returns:
        What was filled, with the token of its undo; nothing for a track with fewer than two keyframes of a
        class (its old interpolated boxes still go).

    Raises:
        CodedError: ``tracks_need_boxes`` for a project that is not a detection.
    """
    if store.get(project_id).task is not Task.DETECTION:
        raise CodedError("tracks_need_boxes", "Tracks and interpolation are for the boxes of a detection.")
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        images = found.images if found else {}
        plan = fill_plan(order, images, track)
        changes: dict[str, tuple[list[Label], str]] = {}
        held = 0
        for image_id in order:
            current = images.get(image_id, [])
            if image_id in plan and has_pending(current):
                held += 1
            new = with_fill(current, track, plan.get(image_id))
            if new is not None:
                changes[image_id] = (new, edit.revision(current))
        if not changes:
            return TrackFill(0, 0, held)
        backup = make_backup(project_dir, VIA)
        saved, refused = edit.save_many_image_labels(store, project_id, changes, VIA)
        before = {image_id: images.get(image_id, []) for image_id in saved}
        about = {"backup": backup, "origin": VIA, "track": track}
        token = bulk.record_undo(project_dir, before, about)[0] if before else ""
    filled = sum(1 for image_id in saved if image_id in plan)
    skipped = held + sum(1 for item in refused if item["id"] in plan)
    return TrackFill(filled, len(saved), skipped, tuple(i for i in order if i in before), token)
