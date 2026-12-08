"""Curation of video frames per video and per clip (#628).

The frames of a video task are images that keep ``video``, ``frame`` and ``time`` (docs/VIDEO.md). Here they
are put back in order, cut into **clips** (runs of consecutive frames that look alike) and thinned (keep one
frame in every N of a clip, leave out the rest) without any new computation:

- the clip borders come from the distance between two consecutive frames: the cosine distance of the
  similarity map's embeddings when every frame of the video has one, else the Hamming distance of the
  perceptual hashes (as a fraction of 64 bits), else the video is one clip;
- the uniqueness scores and the issues the curation already found are shown per frame and per clip;
- thinning only chooses which frames to leave out; the caller excludes them with the manifest, so the
  exclude/restore behaviour (reversible, with a reason) is the one of every other image;
- the **clips with objects** of a class are the runs of consecutive active frames that have a label (or a
  pre-annotation) of that class, offered for review in the gallery and in FiftyOne.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

import numpy as np

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.curation.issues import NEAR_DUPLICATE
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label, is_preannotation

#: Why the frames left out by thinning are excluded (the restore brings back only these).
THIN_REASON = "video_thin"
EMBEDDINGS, HASHES, NO_BASIS = "embeddings", "hash", "none"
#: Default distance between consecutive frames above which a new clip starts, per basis.
DEFAULT_DISTANCE = {EMBEDDINGS: 0.1, HASHES: 0.2, NO_BASIS: 0.0}
HASH_BITS = 64
PICKS = ("step", "unique")
MAX_EVERY = 10_000
#: Class of the clips with objects of any class (:func:`object_clips` with ``by_class=False``).
ANY_CLASS = ""


@dataclass
class Clip:
    """A run of consecutive frames of one video that look alike.

    Attributes:
        index: position of the clip in the video (0, 1, ...).
        ids: ids of its frames, in video order.
        first: index in the video of its first frame (None when unknown).
        last: index in the video of its last frame (None when unknown).
        start: time in seconds of its first frame (None when unknown).
    """

    index: int
    ids: list[str]
    first: int | None
    last: int | None
    start: float | None


def order_key(record: ImageRecord) -> tuple[float, float, str]:
    """Sort key that puts the frames of a video in time order (unknown positions last).

    Args:
        record: a frame.

    Returns:
        ``(frame, time, name)``.
    """
    frame = math.inf if record.frame is None else float(record.frame)
    seconds = math.inf if record.time is None else record.time
    return frame, seconds, record.name


def group_by_video(records: list[ImageRecord]) -> dict[str, list[ImageRecord]]:
    """The images that come from a video, by video and in frame order (images of no video are left out).

    Args:
        records: images of the project (any status).

    Returns:
        Video id to its frames, sorted by position in the video; videos in order of first appearance.
    """
    videos: dict[str, list[ImageRecord]] = {}
    for record in records:
        if record.video:
            videos.setdefault(record.video, []).append(record)
    return {video: sorted(frames, key=order_key) for video, frames in videos.items()}


def _unit(vectors: np.ndarray) -> np.ndarray:
    """Rows scaled to length 1 (zero rows stay zero).

    Args:
        vectors: embeddings, one row each.

    Returns:
        The normalised rows as float32.
    """
    unit = vectors.astype(np.float32)
    return unit / np.maximum(np.linalg.norm(unit, axis=1, keepdims=True), 1e-12)


def step_distances(frames: list[ImageRecord], vectors: Mapping[str, np.ndarray]) -> tuple[str, list[float]]:
    """Distance between each frame and the next one, on the best signal the frames have.

    Args:
        frames: frames of one video in order.
        vectors: embedding of the images that have one (id to row).

    Returns:
        The basis (``embeddings``, ``hash`` or ``none``) and ``len(frames) - 1`` distances in 0..1 (empty
        for ``none``).
    """
    if len(frames) < 2:
        return NO_BASIS, []
    if all(f.id in vectors for f in frames):
        unit = _unit(np.stack([vectors[f.id] for f in frames]))
        steps = 1.0 - np.einsum("ij,ij->i", unit[:-1], unit[1:])
        return EMBEDDINGS, [max(0.0, float(d)) for d in steps]
    if all(f.phash for f in frames):
        values = [int(f.phash, 16) for f in frames]
        return HASHES, [(a ^ b).bit_count() / HASH_BITS for a, b in zip(values, values[1:], strict=False)]
    return NO_BASIS, []


def split_clips(frames: list[ImageRecord], distances: list[float], threshold: float) -> list[Clip]:
    """Cut a video into clips where two consecutive frames are farther apart than ``threshold``.

    Args:
        frames: frames of one video in order.
        distances: ``step_distances`` of those frames (empty: one clip).
        threshold: a distance above this starts a new clip.

    Returns:
        The clips, in order (none for no frames).
    """
    groups: list[list[ImageRecord]] = []
    for position, frame in enumerate(frames):
        if not groups or (distances and distances[position - 1] > threshold):
            groups.append([])
        groups[-1].append(frame)
    return [
        Clip(index, [f.id for f in group], group[0].frame, group[-1].frame, group[0].time)
        for index, group in enumerate(groups)
    ]


def thin(
    ids: list[str], every: int, scores: Mapping[str, float] | None = None, pick: str = "step"
) -> list[str]:
    """The frames to keep when one in every ``every`` is kept.

    Args:
        ids: the frames in order (the active ones of a clip or of a video).
        every: keep one frame in every ``every`` (at least 1; 1 keeps all).
        scores: uniqueness of each frame, used by ``pick="unique"``.
        pick: ``step`` keeps the 1st, the (N+1)-th, ... frame; ``unique`` keeps, in each block of ``every``
            frames, the most unique one (the first on a tie or without scores).

    Returns:
        The ids to keep, in order; always the first frame when there is any.
    """
    every = max(1, every)
    if pick != "unique" or not scores:
        return ids[::every]
    kept = []
    for start in range(0, len(ids), every):
        block = ids[start : start + every]
        kept.append(max(block, key=lambda i: scores.get(i, -1.0)))  # max keeps the first of equal scores
    return kept


def _mean(values: list[float]) -> float | None:
    """Mean rounded to 4 places.

    Args:
        values: numbers.

    Returns:
        Their mean, or None for none.
    """
    return round(sum(values) / len(values), 4) if values else None


def _frame_row(record: ImageRecord, clip: int, scores: Mapping[str, float]) -> dict[str, Any]:
    """One frame of the timeline.

    Args:
        record: the frame.
        clip: index of its clip.
        scores: uniqueness by image id.

    Returns:
        ``{id, frame, time, status, uniqueness, issues, clip}``.
    """
    return {
        "id": record.id,
        "frame": record.frame,
        "time": record.time,
        "status": record.status,
        "uniqueness": scores.get(record.id),
        "issues": list(record.issues),
        "clip": clip,
    }


def _clip_row(clip: Clip, records: Mapping[str, ImageRecord], scores: Mapping[str, float]) -> dict[str, Any]:
    """Counts and means of one clip.

    Args:
        clip: the clip.
        records: the video's frames by id.
        scores: uniqueness by image id.

    Returns:
        ``{index, image, first, last, start, count, active, excluded, near_duplicates, uniqueness}``
        (``image`` is the id of its first frame); the mean is over the active frames that have a score.
    """
    frames = [records[i] for i in clip.ids]
    active = [f for f in frames if f.status == ACTIVE]
    return {
        "index": clip.index,
        "image": clip.ids[0],
        "first": clip.first,
        "last": clip.last,
        "start": clip.start,
        "count": len(frames),
        "active": len(active),
        "excluded": sum(1 for f in frames if f.status == EXCLUDED),
        "near_duplicates": sum(1 for f in active if NEAR_DUPLICATE in f.issues),
        "uniqueness": _mean([scores[f.id] for f in active if f.id in scores]),
    }


def analyse(
    frames: list[ImageRecord],
    vectors: Mapping[str, np.ndarray],
    scores: Mapping[str, float],
    distance: float | None = None,
) -> dict[str, Any]:
    """Clips and statistics of one video.

    Args:
        frames: its frames in order (any status).
        vectors: embeddings by image id (may be empty).
        scores: uniqueness by image id (may be empty).
        distance: distance above which a clip ends; None takes the default of the basis.

    Returns:
        ``{basis, distance, clips, frames, active, excluded, near_duplicates, uniqueness}``: ``clips`` are
        the rows of :func:`_clip_row`, ``frames`` the timeline rows (:func:`_frame_row`) and the other
        numbers cover the whole video.
    """
    basis, threshold, clips = clips_of(frames, vectors, distance)
    by_id = {f.id: f for f in frames}
    clip_of = {i: clip.index for clip in clips for i in clip.ids}
    active = [f for f in frames if f.status == ACTIVE]
    return {
        "basis": basis,
        "distance": threshold,
        "clips": [_clip_row(c, by_id, scores) for c in clips],
        "frames": [_frame_row(f, clip_of[f.id], scores) for f in frames],
        "active": len(active),
        "excluded": len(frames) - len(active),
        "near_duplicates": sum(1 for f in active if NEAR_DUPLICATE in f.issues),
        "uniqueness": _mean([scores[f.id] for f in active if f.id in scores]),
    }


def clips_of(
    frames: list[ImageRecord], vectors: Mapping[str, np.ndarray], distance: float | None = None
) -> tuple[str, float, list[Clip]]:
    """The clips of one video with the basis and the distance used.

    Args:
        frames: its frames in order (any status).
        vectors: embeddings by image id.
        distance: distance above which a clip ends; None takes the default of the basis.

    Returns:
        ``(basis, distance, clips)``.
    """
    basis, steps = step_distances(frames, vectors)
    threshold = DEFAULT_DISTANCE[basis] if distance is None else distance
    return basis, threshold, split_clips(frames, steps, threshold)


def plan_thin(
    frames: list[ImageRecord],
    clips: list[Clip],
    scores: Mapping[str, float],
    every: int,
    clip: int | None = None,
    pick: str = "step",
) -> tuple[list[str], list[str]]:
    """Which active frames to keep and which to leave out when thinning a clip (or every clip).

    Args:
        frames: frames of one video (any status).
        clips: its clips (:func:`clips_of`).
        scores: uniqueness by image id.
        every: keep one frame in every ``every``.
        clip: index of the clip to thin; None thins each clip of the video on its own.
        pick: see :func:`thin`.

    Returns:
        ``(keep, drop)``: ids of the active frames kept and left out (the frames of other clips are in
        neither list).
    """
    status = {f.id: f.status for f in frames}
    keep: list[str] = []
    drop: list[str] = []
    for part in clips:
        if clip is not None and part.index != clip:
            continue
        active = [i for i in part.ids if status[i] == ACTIVE]
        kept = thin(active, every, scores, pick)
        chosen = set(kept)
        keep += kept
        drop += [i for i in active if i not in chosen]
    return keep, drop


def thinned(frames: list[ImageRecord], clips: list[Clip], clip: int | None = None) -> list[str]:
    """Ids of the frames that thinning excluded earlier (restoring brings back only these).

    Args:
        frames: frames of one video.
        clips: its clips (:func:`clips_of`).
        clip: restrict to this clip; None for the whole video.

    Returns:
        The excluded frames whose reason is :data:`THIN_REASON`.
    """
    wanted = {i for c in clips if clip is None or c.index == clip for i in c.ids}
    return [
        f.id for f in frames if f.status == EXCLUDED and f.excluded_reason == THIN_REASON and f.id in wanted
    ]


@dataclass
class ObjectClip:
    """A run of consecutive active frames of one video that hold objects of one class.

    Attributes:
        label: the class (:data:`ANY_CLASS` for objects of any class).
        ids: ids of its frames, in video order.
        first: index in the video of its first frame (None when unknown).
        last: index in the video of its last frame (None when unknown).
        start: time in seconds of its first frame (None when unknown).
        objects: labels of the class in its frames.
        preannotations: how many of those labels are pre-annotations not reviewed yet.
    """

    label: str
    ids: list[str]
    first: int | None
    last: int | None
    start: float | None
    objects: int
    preannotations: int

    def row(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            ``{label, ids, image, first, last, start, count, objects, preannotations}`` (``image`` is the id
            of its first frame, ``count`` the number of frames).
        """
        return {
            "label": self.label,
            "ids": self.ids,
            "image": self.ids[0],
            "first": self.first,
            "last": self.last,
            "start": self.start,
            "count": len(self.ids),
            "objects": self.objects,
            "preannotations": self.preannotations,
        }


def object_clips(
    frames: list[ImageRecord], labels: Mapping[str, list[Label]], by_class: bool = True
) -> list[ObjectClip]:
    """The runs of consecutive active frames that hold objects, per class.

    Excluded frames are left out first, so the frames on both sides of one are consecutive. Values of a
    regression target are not objects.

    Args:
        frames: frames of one video in order (any status).
        labels: labels and pre-annotations by image id.
        by_class: False puts every class together (the clips with objects of any class, :data:`ANY_CLASS`).

    Returns:
        The clips, ordered by their first frame and then by class.
    """
    active = [f for f in frames if f.status == ACTIVE]
    runs: list[tuple[str, list[int], list[Label]]] = []  # (class, positions in ``active``, its labels)
    growing: dict[str, tuple[str, list[int], list[Label]]] = {}  # class -> its latest run
    for position, record in enumerate(active):
        found: dict[str, list[Label]] = {}
        for label in labels.get(record.id, []):
            if label.value is None:
                found.setdefault(label.label if by_class else ANY_CLASS, []).append(label)
        for name, items in found.items():
            run = growing.get(name)
            if run is None or run[1][-1] != position - 1:  # the class was not on the previous frame
                run = growing[name] = (name, [], [])
                runs.append(run)
            run[1].append(position)
            run[2].extend(items)
    runs.sort(key=lambda run: (run[1][0], run[0]))
    return [
        ObjectClip(
            label=name,
            ids=[active[p].id for p in positions],
            first=active[positions[0]].frame,
            last=active[positions[-1]].frame,
            start=active[positions[0]].time,
            objects=len(items),
            preannotations=sum(1 for lb in items if is_preannotation(lb)),
        )
        for name, positions, items in runs
    ]
