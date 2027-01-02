"""Where a video is cut into segments: time gaps, segment sizes and the frames of each piece."""

from __future__ import annotations

import logging
import math
from bisect import bisect_left
from pathlib import Path
from typing import Any

from activelabel.core.storage import DamagedFile
from activelabel.images.manifest import ImageRecord
from activelabel.images.video import VideoStore

log = logging.getLogger(__name__)

SEGMENTS_PER_VIDEO = 10  # a split video gives at least about this many segments...
MAX_SEGMENTS_PER_VIDEO = 20  # ...more when its classes need them (see segments_per_video), up to this...
SEGMENT_MIN_FRAMES = 2  # ...of at least this many frames...
SEGMENT_MAX_FRAMES = 30  # ...and at most this many (long videos give more segments)
MAX_GAP_SHARE = 0.1  # the safety gap of a cut video leaves out at most about this share of its frames


def segments_per_video(classes: int, smallest: float) -> int:
    """How many segments a cut video aims at: enough for the smallest part to get one per class.

    A part with share ``s`` gets about ``s`` of the segments; to hold ``classes`` classes that live in
    different stretches of the video it needs ``classes`` segments, so ``classes / s`` in all (at least
    ``SEGMENTS_PER_VIDEO``, at most ``MAX_SEGMENTS_PER_VIDEO``).

    Args:
        classes: number of classes in the frames of the video.
        smallest: the smallest requested share of a part (0..1).

    Returns:
        The number of segments to aim at.
    """
    wanted = math.ceil(classes / smallest) if smallest > 0 else SEGMENTS_PER_VIDEO
    return min(MAX_SEGMENTS_PER_VIDEO, max(SEGMENTS_PER_VIDEO, wanted))


def chunks(frames: int, pieces: int = SEGMENTS_PER_VIDEO) -> list[tuple[int, int]]:
    """Bounds ``(start, stop)`` of the contiguous segments of a video with ``frames`` frames.

    Length = ``frames / pieces`` rounded up, at least 2 and at most 30 frames (so a video gives about
    ``pieces`` segments, more when it is long); a last piece of 1 frame joins the previous segment.

    Args:
        frames: number of frames of the video.
        pieces: how many segments to aim at (see :func:`segments_per_video`).

    Returns:
        The ``(start, stop)`` frame positions of each segment (``stop`` excluded), in order.
    """
    length = min(SEGMENT_MAX_FRAMES, max(SEGMENT_MIN_FRAMES, -(-frames // pieces)))
    out = [(a, min(frames, a + length)) for a in range(0, frames, length)]
    if len(out) > 1 and out[-1][1] - out[-1][0] < SEGMENT_MIN_FRAMES:
        out[-2:] = [(out[-2][0], frames)]
    return out


def video_meta(project_dir: Path, tasks: list[Any]) -> tuple[dict[str, str], dict[str, float]]:
    """Names and frame rates of the project's videos (``{id: name}``, ``{id: fps}``).

    Args:
        project_dir: folder of the project.
        tasks: its tasks; a video missing from the store takes its frame rate from the task that
            has it as ``source``.

    Returns:
        The names and the frame rates, by video id.
    """
    names: dict[str, str] = {}
    fps: dict[str, float] = {}
    try:
        for info in VideoStore(project_dir).list():
            names[info.id] = info.name
            fps[info.id] = info.fps
    except DamagedFile:
        log.warning(
            "Video store of %s is damaged: names and frame rates come from the tasks",
            project_dir,
            exc_info=True,
        )
    for task in tasks:
        source = task.source or {}
        video = str(source.get("video", ""))
        if video and source.get("fps") and video not in fps:
            fps[video] = float(source["fps"])
    return names, fps


def gap_ids(
    frames_of: dict[str, list[str]],
    times: dict[str, float | None],
    protected: set[str],
    droppable: set[str],
    seconds: dict[str, float],
    by_order: set[str] | frozenset[str] = frozenset(),
) -> dict[str, set[str]]:
    """Per video, the droppable frames within its gap of a protected frame.

    The gap is measured in seconds when every frame has a time; a video in ``by_order`` (frames without a
    time) loses the droppable frames directly next to a protected one in frame order (a gap of one frame).

    Args:
        frames_of: video id -> its candidate frames.
        times: image id -> time in its video in seconds (None = unknown).
        protected: frames that keep their neighborhood (val/test).
        droppable: frames that may be left out (train or the folds).
        seconds: video id -> its safety gap in seconds (absent, 0 or less = no frame is dropped).
        by_order: videos whose gap is one frame in frame order, because a frame has no time.

    Returns:
        Video id -> the frames to leave out; videos with none are absent.
    """
    out: dict[str, set[str]] = {}
    for video, ids in frames_of.items():
        if video in by_order:
            near_frames = {
                ids[j]
                for n, i in enumerate(ids)
                if i in protected
                for j in (n - 1, n + 1)
                if 0 <= j < len(ids) and ids[j] in droppable and ids[j] not in protected
            }
            if near_frames:
                out[video] = near_frames
            continue
        if seconds.get(video, 0.0) <= 0:
            continue
        at: dict[str, float] = {}
        for i in ids:
            t = times.get(i)
            if t is None:
                break
            at[i] = t
        if len(at) < len(ids):
            continue  # no time for some frame: nothing to measure the gap with
        near = sorted(at[i] for i in ids if i in protected)
        drop: set[str] = set()
        for i in ids if near else ():
            if i not in droppable:
                continue
            k = bisect_left(near, at[i])
            closest = min(abs(at[i] - near[j]) for j in (k - 1, k) if 0 <= j < len(near))
            if closest <= seconds[video] + 1e-9:
                drop.add(i)
        if drop:
            out[video] = drop
    return out


def find_video_gaps(
    frames_of: dict[str, list[str]],
    times: dict[str, float | None],
    duplicate_of: dict[str, str],
    seconds: float,
) -> dict[str, float]:
    """The safety gap of each cut video, in seconds, before :func:`fit_gaps` shrinks it for a short video.

    The gap grows to one frame interval (the median time between consecutive frames: a sparse video
    still loses its direct neighbors) and to the longest time between two frames of the video that the
    curation found to be near duplicates (scenes that barely change are guarded as far as they look the
    same), but no more than a tenth of the video's duration, so every part keeps most of its frames.
    ``seconds`` of 0 turns the gap off.

    Args:
        frames_of: video id -> its candidate frames, in time order.
        times: image id -> time in its video in seconds (None = unknown).
        duplicate_of: near-duplicate links (``duplicate -> kept``) of the curation.
        seconds: the requested gap.

    Returns:
        Video id -> its gap (0 for a video with a frame of unknown time: it gets a gap of one frame instead,
        see :func:`gap_ids`).
    """
    out: dict[str, float] = {}
    for video, ids in frames_of.items():
        at = [times.get(i) for i in ids]
        if seconds <= 0 or any(t is None for t in at):
            out[video] = 0.0 if seconds > 0 else seconds  # no time for a frame: no gap is applied
            continue
        known = [float(t) for t in at if t is not None]
        step = frame_step(known)
        members = set(ids)
        spans = [
            abs(float(times[a] or 0.0) - float(times[b] or 0.0))
            for a, b in duplicate_of.items()
            if a in members and b in members
        ]
        cap = (known[-1] - known[0]) / SEGMENTS_PER_VIDEO if len(known) > 1 else 0.0
        out[video] = max(seconds, min(max([step, *spans]), max(cap, seconds)))
    return out


def frame_step(known: list[float]) -> float:
    """The frame interval of a video: the median time between consecutive frames.

    Args:
        known: the times of its frames, in time order.

    Returns:
        The interval in seconds (0 without two frames at different times).
    """
    steps = sorted(b - a for a, b in zip(known, known[1:], strict=False) if b > a)
    return steps[len(steps) // 2] if steps else 0.0


def _left_out(
    video: str,
    ids: list[str],
    times: dict[str, float | None],
    guards: list[tuple[set[str], set[str]]],
    seconds: float,
) -> int:
    """How many frames of a video a gap of ``seconds`` leaves out, for every pair of parts it guards.

    Args:
        video: id of the video.
        ids: its candidate frames, in time order.
        times: image id -> time in its video in seconds.
        guards: ``(protected frames, frames that lose their neighbors)`` pairs.
        seconds: the gap.

    Returns:
        The number of frames left out.
    """
    out: set[str] = set()
    for kept, losing in guards:
        out |= gap_ids({video: ids}, times, kept, losing, {video: seconds}).get(video, set())
    return len(out)


def fit_gaps(
    frames_of: dict[str, list[str]],
    times: dict[str, float | None],
    guards: list[tuple[set[str], set[str]]],
    gaps: dict[str, float],
) -> dict[str, float]:
    """The gaps shrunk, video by video, so each leaves out at most ``MAX_GAP_SHARE`` of the video's frames.

    In a short clip cut into many segments, a gap of half a second around every val/test segment could take
    most of the training frames. The gap then shrinks, a frame interval at a time, to the largest one that
    leaves out at most that share; it never goes below one frame interval (the frames right next to a
    segment of another part still go). The same rule holds for every video: a long one keeps its gap.

    Args:
        frames_of: video id -> its candidate frames, in time order.
        times: image id -> time in its video in seconds (None = unknown).
        guards: ``(protected frames, frames that lose their neighbors)`` pairs of the split.
        gaps: video id -> its gap from :func:`find_video_gaps`.

    Returns:
        Video id -> the gap to use, in seconds.
    """
    out = dict(gaps)
    for video, ids in frames_of.items():
        seconds = gaps.get(video, 0.0)
        if seconds <= 0 or any(times.get(i) is None for i in ids):
            continue
        step = frame_step([float(times[i] or 0.0) for i in ids])
        limit = MAX_GAP_SHARE * len(ids)
        if step <= 0 or seconds <= step or _left_out(video, ids, times, guards, seconds) <= limit:
            continue
        best, low, high = 1, 2, math.floor(seconds / step + 1e-9)
        while low <= high:  # the largest gap, in whole frame intervals, within the limit
            middle = (low + high) // 2
            if _left_out(video, ids, times, guards, middle * step) <= limit:
                best, low = middle, middle + 1
            else:
                high = middle - 1
        out[video] = min(seconds, best * step)
    return out


def _segments(
    video: str, ids: list[str], segment_of: dict[str, tuple[str, int]], where: dict[str, dict[str, Any]]
) -> list[tuple[list[str], dict[str, Any]]]:
    """Segments of a cut video as ``(frames in time order, part key)``; every frame of one is in one part.

    Args:
        video: id of the video.
        ids: its candidate frames, in time order.
        segment_of: image id -> ``(video, segment number)``.
        where: image id -> key of the part it is in (``{"part": ...}``, plus ``fold`` for a fold).

    Returns:
        One entry per segment, in segment order, with the part of its first frame.
    """
    found: dict[int, list[str]] = {}
    for i in ids:
        if i in segment_of and segment_of[i][0] == video:
            found.setdefault(segment_of[i][1], []).append(i)
    return [(images, where[images[0]]) for _, images in sorted(found.items())]


def seconds_in_video(record: Any, fps: dict[str, float]) -> float | None:
    """The time of an image in its video (seconds), or None when it cannot be known.

    Args:
        record: the image's manifest record (``time``, ``frame`` and ``video`` are used).
        fps: video id -> frames per second.

    Returns:
        Its ``time``, else its frame divided by the video's frame rate, else None.
    """
    if record.time is not None:
        return float(record.time)
    if record.frame is not None and fps.get(record.video):
        return record.frame / fps[record.video]
    return None


def _frame_no(record: Any, position: int) -> int:
    """The frame number of an image: the one in the manifest, or its position in the video's order.

    Args:
        record: the image's manifest record.
        position: its position among the frames of its video.

    Returns:
        The frame number.
    """
    return position if record.frame is None else record.frame


def video_report(
    frames_of: dict[str, list[str]],
    records: dict[str, ImageRecord],
    names: dict[str, str],
    split: set[str],
    segment_of: dict[str, tuple[str, int]],
    where: dict[str, dict[str, Any]],
    gap: dict[str, set[str]],
    gaps: dict[str, float],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The entry of every video of a split, and the warnings about the videos that were cut.

    Args:
        frames_of: video id -> its candidate frames in time order.
        records: image id -> its record.
        names: video id -> its file name.
        split: the videos cut into segments.
        segment_of: image id -> ``(video, segment number)`` for the frames of the cut videos.
        where: image id -> the key of its part (before the safety gap).
        gap: video id -> the frames left out as its safety gap.
        gaps: video id -> the safety gap used, in seconds.

    Returns:
        One ``{video, name, frames, split, segments, gap, gap_seconds}`` per video, and a ``video_split``
        warning per video whose segments ended in two parts or more (plus one ``video_parts_shared`` when
        there is any).
    """
    videos: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    for video, ids in frames_of.items():
        index = {i: n for n, i in enumerate(ids)}
        segs = _segments(video, ids, segment_of, where)
        cut = video in split and len({tuple(key.items()) for _, key in segs}) >= 2
        segments = [
            {
                **key,
                "first_frame": _frame_no(records[images[0]], index[images[0]]),
                "last_frame": _frame_no(records[images[-1]], index[images[-1]]),
            }
            for images, key in segs
        ]
        entry = {
            "video": video,
            "name": names.get(video, video),
            "frames": len(ids),
            "split": cut,
            "segments": segments if cut else [],
            "gap": len(gap.get(video, ())),
            "gap_seconds": round(gaps.get(video, 0.0), 3) if cut else 0.0,
        }
        videos.append(entry)
        if cut:
            spread = [p for p in ("val", "test", "fold") if any(key["part"] == p for _, key in segs)]
            warnings.append(
                {
                    "code": "video_split",
                    "video": video,
                    "name": entry["name"],
                    "segments": len(segs),
                    "parts": spread,
                    "gap": entry["gap"],
                }
            )
    shared = [v["video"] for v in videos if v["split"]]
    if shared:  # the same scene on both sides: the scores measure seen videos, not new ones
        warnings.append({"code": "video_parts_shared", "videos": len(shared)})
    return videos, warnings
