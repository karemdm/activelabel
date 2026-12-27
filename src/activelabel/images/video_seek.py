"""Read selected frames of a video, seeking past the frames nobody asked for.

The frame index is the position of the frame in display order, as reading the video from the
start would count it. Reading from the start is exact but decodes every frame before the range;
seeking jumps to a keyframe near the wanted frame and decodes only from there. To give exactly the
frames the sequential read gives, the seeking read names each decoded frame by its timestamp:

1. The packets are read without decoding them (fast) to learn the timestamp of every frame; sorted,
   they give the index of each timestamp, and the keyframes say how far back a seek lands.
2. After a seek, frames are decoded forward and each one is named by its timestamp. A timestamp
   that is unknown, a frame past the wanted one, or a gap between two frames stops the seeking.

Whenever the packets give no reliable timestamps (packets without time or with repeated times, a
first frame that does not match, a seek that fails), the frames are read in sequence instead.
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Iterator
from pathlib import Path

import cv2
import numpy as np

from activelabel.jobs.jobs import Progress

SEEK_SAVING = 24  # frames a seek must save over reading on before it is worth its own cost
SEEK_BACK = 18  # frames before the target where OpenCV starts looking for a keyframe (16) plus a margin
REORDER_MARGIN = 256  # packets read past the last wanted frame: frames decode out of order within this
CHECK_EVERY = 100  # frames between two checks for cancellation


class SeekUnreliable(Exception):
    """The timestamps of the video cannot name its frames: read them in sequence."""


class FrameTimes:
    """Timestamps of the frames of a video, in display order, and where its keyframes are.

    Attributes:
        times: timestamp in milliseconds of each frame, sorted (``times[i]`` is frame ``i``).
        index: frame index of each timestamp.
        keyframes: sorted frame indexes of the keyframes.
    """

    def __init__(self, times: list[float], keyframes: list[int]) -> None:
        """Keep the timestamps and build the lookup by timestamp.

        Args:
            times: timestamp of each frame, sorted and with no repeats.
            keyframes: sorted frame indexes of the keyframes.
        """
        self.times = times
        self.index = {t: i for i, t in enumerate(times)}
        self.keyframes = keyframes

    def seek_cost(self, target: int) -> int:
        """Frames decoded to reach ``target`` after a seek.

        Args:
            target: the wanted frame.

        Returns:
            The distance from the keyframe the seek lands on to ``target``.
        """
        position = bisect_right(self.keyframes, max(0, target - SEEK_BACK)) - 1
        return target - (self.keyframes[position] if position >= 0 else 0)


def read_frame_times(video: Path, last: int) -> FrameTimes:
    """Timestamps of the frames up to ``last``, read from the packets without decoding them.

    Args:
        video: the video file.
        last: the last frame needed.

    Returns:
        The timestamps and keyframes of the frames read.

    Raises:
        SeekUnreliable: the packets cannot be read raw, a packet is empty, two frames share a
            timestamp, or the file has fewer frames than ``last + 1``.
    """
    cap = cv2.VideoCapture(str(video))
    stamps: list[tuple[float, bool]] = []
    try:
        if not cap.set(cv2.CAP_PROP_FORMAT, -1):  # -1 = give the packets without decoding them
            raise SeekUnreliable("raw packets unavailable")
        while len(stamps) <= last + REORDER_MARGIN and cap.grab():
            ok, packet = cap.retrieve()
            if not ok or packet is None or packet.size == 0:
                raise SeekUnreliable("empty packet")
            stamps.append((cap.get(cv2.CAP_PROP_POS_MSEC), bool(cap.get(cv2.CAP_PROP_LRF_HAS_KEY_FRAME))))
    finally:
        cap.release()
    stamps.sort()
    times = [t for t, _ in stamps]
    if len(times) <= last or len(set(times)) != len(times):
        raise SeekUnreliable("timestamps missing or repeated")
    return FrameTimes(times, [i for i, (_, key) in enumerate(stamps) if key])


def read_sequential(
    video: Path, start: int, stop: int, step: int, progress: Progress | None = None
) -> Iterator[tuple[int, np.ndarray]]:
    """Frames ``start, start+step, ... <= stop``, decoding every frame from the first one.

    Args:
        video: the video file.
        start: first frame.
        stop: last frame, included.
        step: take one frame every ``step`` frames.
        progress: checked for cancellation every ``CHECK_EVERY`` skipped frames (None = never).

    Yields:
        ``(frame index, BGR image)`` in order; it stops early when the file ends early.
    """
    cap = cv2.VideoCapture(str(video))
    try:
        for index in range(stop + 1):
            if not cap.grab():
                return
            if index < start or (index - start) % step:
                if progress is not None and index % CHECK_EVERY == 0:
                    progress.check()
                continue
            ok, image = cap.retrieve()
            if not ok:
                return
            yield index, image
    finally:
        cap.release()


def read_seeking(
    video: Path, times: FrameTimes, wanted: range, progress: Progress | None = None
) -> Iterator[tuple[int, np.ndarray]]:
    """The ``wanted`` frames, seeking whenever that decodes fewer frames than reading on.

    Args:
        video: the video file.
        times: the timestamps of its frames (from :func:`read_frame_times`).
        wanted: the frame indexes to give, increasing.
        progress: checked for cancellation every ``CHECK_EVERY`` decoded frames (None = never).

    Yields:
        ``(frame index, BGR image)`` for every wanted frame, in order.

    Raises:
        SeekUnreliable: a decoded frame cannot be named by its timestamp, or the file ends early.
    """
    cap = cv2.VideoCapture(str(video))
    try:
        current = _grab_named(cap, times)
        if current != 0:
            raise SeekUnreliable("first frame does not match")
        decoded = 0
        for target in wanted:
            if target - current > times.seek_cost(target) + SEEK_SAVING:
                current = _seek(cap, times, target)
            while current < target:
                following = _grab_named(cap, times)
                if following != current + 1:
                    raise SeekUnreliable("gap between frames")
                current = following
                decoded += 1
                if progress is not None and decoded % CHECK_EVERY == 0:
                    progress.check()
            ok, image = cap.retrieve()
            if not ok:
                raise SeekUnreliable("frame not retrieved")
            yield target, image
    finally:
        cap.release()


def _grab_named(cap: cv2.VideoCapture, times: FrameTimes) -> int:
    """Decode the next frame and name it by its timestamp.

    Args:
        cap: the open video.
        times: the timestamps of its frames.

    Returns:
        The index of the frame decoded.

    Raises:
        SeekUnreliable: there is no next frame, or its timestamp is unknown.
    """
    if not cap.grab():
        raise SeekUnreliable("file ended")
    index = times.index.get(cap.get(cv2.CAP_PROP_POS_MSEC))
    if index is None:
        raise SeekUnreliable("unknown timestamp")
    return index


def _seek(cap: cv2.VideoCapture, times: FrameTimes, target: int) -> int:
    """Seek to a frame at or a little before ``target`` and decode it.

    OpenCV jumps to the keyframe before the requested time and decodes forward to it; the frame
    reached is then named by its timestamp, so a seek that lands off target is still exact.

    Args:
        cap: the open video.
        times: the timestamps of its frames.
        target: the wanted frame.

    Returns:
        The index of the frame decoded (``<= target``).

    Raises:
        SeekUnreliable: the seek fails or lands past ``target``.
    """
    if not cap.set(cv2.CAP_PROP_POS_MSEC, times.times[max(0, target - 2)]):
        raise SeekUnreliable("seek failed")
    index = _grab_named(cap, times)
    if index > target:
        raise SeekUnreliable("seek landed past the frame")
    return index


def read_frames(
    video: Path, start: int, stop: int, step: int, progress: Progress | None = None
) -> Iterator[tuple[int, np.ndarray]]:
    """Frames ``start, start+step, ... <= stop``: the same as reading in sequence, usually faster.

    Seeks only when a jump saves frames; otherwise, or when the timestamps are not reliable, it
    reads in sequence. A seeking read that turns unreliable halfway starts again in sequence and
    gives again the frames it already gave (same indexes, same images).

    Args:
        video: the video file.
        start: first frame.
        stop: last frame, included.
        step: take one frame every ``step`` frames.
        progress: checked for cancellation (None = never).

    Yields:
        ``(frame index, BGR image)`` in order; fewer than planned when the file ends early.
    """
    wanted = range(start, stop + 1, step)
    if max(start, step) > SEEK_SAVING:
        try:
            times = read_frame_times(video, wanted[-1])
            yield from read_seeking(video, times, wanted, progress)
            return
        except SeekUnreliable:
            pass
    yield from read_sequential(video, start, stop, step, progress)
