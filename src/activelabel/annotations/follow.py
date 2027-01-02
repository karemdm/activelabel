"""Following the box of a track from a keyframe through the next or the previous frames of its video.

Ported from ``labeling/followed.py`` of Continuous Learning (#4497). A person picks the box of a track on a
frame of a video that is a keyframe (a box of the track that is not ``interpolated``) and asks to follow it
forward or backward. The frames of the follow are those of the video in order (see
:func:`activelabel.images.manifest.frames_of`), narrowed to the task or job of the queue, after or before the
keyframe, at most :data:`FRAMES_MAX`, and never past the next keyframe of the same track: a person's box is
where the follow ends.

Continuous Learning follows the object with the SAM 2.1 video predictor. Here the box is followed by template
matching on the frames (:func:`step`, OpenCV, already a dependency of ActiveLabel): the patch of the box on a
frame is looked for around the same place on the next frame, and the best match, when its normalised
correlation is at least :data:`LOST_SCORE`, is where the box goes, with the same size. The first frame where
no place matches that well ends the follow (the object is lost, covered or out of the frame).

Each frame the box reaches gets one box of the keyframe's class and track, ``interpolated`` like a box filled
between keyframes (:mod:`activelabel.annotations.tracks`): an annotation of the track that goes into versions
and exports, drawn dashed, a keyframe once a person moves, resizes, reclassifies or confirms it. As with
interpolation, the interpolated box the track had on the frame is replaced, a frame with a suggestion still to
review is left as it is, and the boxes of a person are never touched. The frames are written together after
one safety copy, and one token puts them all back (``POST /projects/{id}/labels/bulk/undo``).
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from activelabel.annotations import bulk, edit
from activelabel.annotations.tracks import DIGITS, Fill, keyframes, with_fill
from activelabel.core.errors import CodedError
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import (
    Label,
    annotations_lock,
    has_pending,
    is_preannotation,
    load_annotations,
    load_annotations_readonly,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import ProjectStore

VIA = "follow"  # how the labels a follow wrote are kept in their history
FORWARD = "forward"
BACKWARD = "backward"
DIRECTIONS = (FORWARD, BACKWARD)
FRAMES_DEFAULT = 20  # frames a follow takes after (or before) its keyframe unless asked otherwise
FRAMES_MAX = 100
LOST_SCORE = 0.5  # the least normalised correlation of the best place for the box to still be there
SEARCH = 1.0  # how far around the box the next frame is searched, as a share of the box's side
SEARCH_MIN_PX = 16  # the least margin of the search, in pixels of the frames as they are read
SIDE_MAX = 720  # the longest side the frames are read at (smaller ones are read as they are)
BOX_MIN_PX = 4  # the least side of a box, in pixels of the frames as read, that can be followed

Pixels = tuple[int, int, int, int]  # x, y, width, height in pixels of a frame as read


@dataclass(frozen=True)
class FollowDone:
    """What following a track did.

    Attributes:
        filled: the frames the box reached that hold it now (changed, or already holding that box).
        frames: the frames whose labels changed.
        skipped: the frames the box reached that were left as they were (a suggestion to review, or a save
            refused).
        lost: True when the box was lost before the last frame of the follow.
        ids: the frames whose labels changed, in the order of the video.
        undo: the token that puts those frames back in one step; empty when nothing changed.
    """

    filled: int
    frames: int
    skipped: int
    lost: bool
    ids: tuple[str, ...] = ()
    undo: str = ""


def follow_frames(
    order: Sequence[str],
    images: Mapping[str, list[Label]],
    track: int,
    start: int,
    direction: str,
    count: int,
) -> list[str]:
    """The frames of a follow: the keyframe, then at most ``count`` frames before the next keyframe.

    Args:
        order: the frames of the video in order.
        images: the labels of each image.
        track: the track.
        start: the place of the keyframe in ``order``.
        direction: ``forward`` or ``backward``.
        count: the most frames after the keyframe.

    Returns:
        The image ids, the keyframe first, in the order the box is followed.
    """
    step_by = 1 if direction == FORWARD else -1
    stops = {place for place, _box in keyframes(order, images, track)}
    frames = [order[start]]
    place = start + step_by
    while 0 <= place < len(order) and place not in stops and len(frames) <= count:
        frames.append(order[place])
        place += step_by
    return frames


def read_gray(path: Path) -> np.ndarray:
    """Read a frame in grey levels, its longest side at most :data:`SIDE_MAX`.

    Args:
        path: the image file.

    Returns:
        The pixels ``(H, W)`` as ``uint8``.
    """
    with Image.open(path) as image:
        gray = image.convert("L")
        gray.thumbnail((SIDE_MAX, SIDE_MAX))
        return np.asarray(gray, dtype=np.uint8)


def to_pixels(bbox: Sequence[float], shape: tuple[int, ...]) -> Pixels:
    """The pixels of a relative box on a frame, kept inside the frame.

    Args:
        bbox: ``[x, y, width, height]`` relative to the frame.
        shape: ``(H, W)`` of the frame.

    Returns:
        ``(x, y, width, height)`` in pixels (width and height at least 1).
    """
    h, w = shape[0], shape[1]
    x0 = min(max(round(bbox[0] * w), 0), w - 1)
    y0 = min(max(round(bbox[1] * h), 0), h - 1)
    x1 = min(max(round((bbox[0] + bbox[2]) * w), x0 + 1), w)
    y1 = min(max(round((bbox[1] + bbox[3]) * h), y0 + 1), h)
    return x0, y0, x1 - x0, y1 - y0


def to_relative(box: Pixels, shape: tuple[int, ...]) -> list[float]:
    """The relative box of pixels on a frame.

    Args:
        box: ``(x, y, width, height)`` in pixels.
        shape: ``(H, W)`` of the frame.

    Returns:
        ``[x, y, width, height]`` relative, rounded to 1e-6 as the boxes drawn.
    """
    h, w = shape[0], shape[1]
    return [
        round(box[0] / w, DIGITS),
        round(box[1] / h, DIGITS),
        round(box[2] / w, DIGITS),
        round(box[3] / h, DIGITS),
    ]


def step(before: np.ndarray, after: np.ndarray, box: Pixels) -> tuple[Pixels, float]:
    """Find the box of one frame on the next one: its patch is matched around the same place.

    Args:
        before: the frame the box is on, in grey levels.
        after: the next frame of the follow, the same size.
        box: ``(x, y, width, height)`` of the box on ``before``, in pixels.

    Returns:
        The box on ``after`` (the same size) and the normalised correlation of that place, from -1 to 1
        (0 for a patch without contrast or a box too small to follow).
    """
    x, y, w, h = box
    if w < BOX_MIN_PX or h < BOX_MIN_PX or before.shape != after.shape:
        return box, 0.0
    patch = before[y : y + h, x : x + w]
    if float(patch.std()) < 1e-6:
        return box, 0.0
    margin_x = max(SEARCH_MIN_PX, round(w * SEARCH))
    margin_y = max(SEARCH_MIN_PX, round(h * SEARCH))
    left, top = max(0, x - margin_x), max(0, y - margin_y)
    right = min(after.shape[1], x + w + margin_x)
    bottom = min(after.shape[0], y + h + margin_y)
    area = after[top:bottom, left:right]
    if area.shape[0] < h or area.shape[1] < w:
        return box, 0.0
    scores = cv2.matchTemplate(area, patch, cv2.TM_CCOEFF_NORMED)
    _low, best, _low_at, (bx, by) = cv2.minMaxLoc(np.nan_to_num(scores, nan=0.0, posinf=0.0, neginf=0.0))
    return (left + bx, top + by, w, h), float(best)


def follow_boxes(paths: Sequence[Path], bbox: Sequence[float]) -> tuple[list[list[float]], bool]:
    """Follow a box from the first frame through the others, until it is lost.

    Args:
        paths: the frame files in the order of the follow, the keyframe first.
        bbox: ``[x, y, width, height]`` of the box on the keyframe, relative.

    Returns:
        The relative box on each frame after the keyframe where it was found, in order, and True when it was
        lost before the last frame.
    """
    before = read_gray(paths[0])
    box = to_pixels(bbox, before.shape)
    found: list[list[float]] = []
    for path in paths[1:]:
        after = read_gray(path)
        box, score = step(before, after, box)
        if score < LOST_SCORE:
            return found, True
        found.append(to_relative(box, after.shape))
        before = after
    return found, False


def _keyframe_box(labels: Sequence[Label], track: int) -> Label | None:
    """The box of a person of a track on a frame (its keyframe there).

    Args:
        labels: the labels of the frame.
        track: the track.

    Returns:
        The box, or None when the frame has none.
    """
    return next(
        (
            lb
            for lb in labels
            if lb.bbox is not None and lb.track == track and not lb.interpolated and not is_preannotation(lb)
        ),
        None,
    )


def _plan(
    images: Mapping[str, list[Label]], order: list[str], track: int, image_id: str, direction: str, count: int
) -> tuple[Label, list[str]]:
    """The keyframe's box and the frames of a follow, checked.

    Args:
        images: the labels of each image.
        order: the frames of the video in order.
        track: the track.
        image_id: the keyframe.
        direction: ``forward`` or ``backward``.
        count: the most frames after the keyframe.

    Returns:
        The box and the frames, the keyframe first.

    Raises:
        CodedError: ``follow_needs_keyframe`` when the image is not a frame of the video (or of the queue)
            with a box of a person of the track; ``follow_direction`` for another way.
    """
    if direction not in DIRECTIONS:
        raise CodedError("follow_direction", "A track is followed forward or backward.")
    keyframe = _keyframe_box(images.get(image_id, []), track) if image_id in order else None
    if keyframe is None or keyframe.bbox is None:
        raise CodedError("follow_needs_keyframe", "A track is followed from a box a person drew on a frame.")
    return keyframe, follow_frames(order, images, track, order.index(image_id), direction, count)


def follow_track(
    store: ProjectStore,
    project_id: int,
    records: Mapping[str, ImageRecord],
    order: list[str],
    request: tuple[int, str, str, int],
) -> FollowDone:
    """Follow the box of a track from a keyframe and put a box on each frame it reaches (see the module).

    Args:
        store: the project store.
        project_id: id of the project (detection).
        records: the images of the project, by id (their stored files).
        order: the frames of the video in order, narrowed to the queue.
        request: the track, the keyframe's image id, the way (``forward`` or ``backward``) and the most
            frames after the keyframe.

    Returns:
        What was written, with the token of its undo.

    Raises:
        CodedError: ``tracks_need_boxes`` for a project that is not a detection, ``follow_needs_keyframe``
            and ``follow_direction`` (see :func:`_plan`).
    """
    track, image_id, direction, count = request
    if store.get(project_id).task is not Task.DETECTION:
        raise CodedError("tracks_need_boxes", "Tracks and interpolation are for the boxes of a detection.")
    project_dir = store.dir(project_id)
    found = load_annotations_readonly(project_dir)
    keyframe, frames = _plan(found.images if found else {}, order, track, image_id, direction, count)
    paths = [project_dir / records[i].file for i in frames]
    boxes, lost = follow_boxes(paths, keyframe.bbox or []) if len(frames) > 1 else ([], False)
    plan: dict[str, Fill] = {i: (keyframe.label, box) for i, box in zip(frames[1:], boxes, strict=False)}
    return _write(store, project_id, order, track, plan, lost)


def _write(
    store: ProjectStore, project_id: int, order: list[str], track: int, plan: dict[str, Fill], lost: bool
) -> FollowDone:
    """Put the boxes of a follow on their frames, after one safety copy, with one undo.

    Args:
        store: the project store.
        project_id: id of the project.
        order: the frames of the video in order.
        track: the track.
        plan: the class and the box of each frame the box reached, by image id.
        lost: whether the box was lost.

    Returns:
        What was written.
    """
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        found = load_annotations(project_dir)
        images = found.images if found else {}
        changes: dict[str, tuple[list[Label], str]] = {}
        held = 0
        for image_id, fill in plan.items():
            current = images.get(image_id, [])
            held += has_pending(current) or _keyframe_box(current, track) is not None
            new = with_fill(current, track, fill)
            if new is not None:
                changes[image_id] = (new, edit.revision(current))
        if not changes:
            return FollowDone(len(plan) - held, 0, held, lost)
        backup = make_backup(project_dir, VIA)
        saved, refused = edit.save_many_image_labels(store, project_id, changes, VIA)
        before = {image_id: images.get(image_id, []) for image_id in saved}
        about = {"backup": backup, "origin": VIA, "track": track}
        token = bulk.record_undo(project_dir, before, about)[0] if before else ""
    ids = tuple(i for i in order if i in before)
    skipped = held + len(refused)
    return FollowDone(len(plan) - skipped, len(ids), skipped, lost, ids, token)
