"""Videos of a project and the extraction of their frames (see docs/VIDEO.md).

Videos are kept as uploaded in ``<project>/videos/<id>.<ext>`` (id = first 16 hex digits of the
SHA-256) with their metadata in ``videos.json``. OpenCV reads them; no other tool is needed.
"""

from __future__ import annotations

import math
import shutil
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import cv2

from activelabel.core.errors import CodedError
from activelabel.core.locks import folder_lock_registry
from activelabel.core.safe_paths import is_safe_name
from activelabel.core.storage import known_fields, read_json, write_json
from activelabel.images.video_seek import read_frames
from activelabel.images.video_similar import LastFrame
from activelabel.jobs.jobs import Progress

VIDEO_EXTENSIONS = frozenset({".mp4", ".avi", ".mov", ".mkv", ".webm", ".m4v"})
JPEG_QUALITY = 95
MAX_TASK_FRAMES = 20_000  # frames one task may take from a video
JPEG_BYTES_PER_PIXEL = 0.6  # typical size of a quality-95 frame, to estimate the disk it needs

_lock_for = folder_lock_registry()


@dataclass
class VideoInfo:
    """Metadata of a stored video."""

    id: str
    name: str
    fps: float
    frames: int
    duration: float
    width: int
    height: int
    size_bytes: int
    ext: str = ".mp4"

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            All the fields, as a dict.
        """
        return asdict(self)

    def public(self) -> dict[str, Any]:
        """The form returned by the API (without the file extension).

        Returns:
            All the fields but ``ext``, as a dict.
        """
        data = asdict(self)
        data.pop("ext")
        return data


def probe(path: Path) -> tuple[float, int, int, int]:
    """Read ``(fps, frames, width, height)`` of a video.

    Args:
        path: the video file.

    Returns:
        The frame rate, the number of frames, the width and the height in pixels.

    Raises:
        CodedError: OpenCV cannot read it, or it has no frames or no frame rate.
    """
    cap = cv2.VideoCapture(str(path))
    try:
        if not cap.isOpened():
            raise CodedError("video_unreadable", "This file is not a video that can be read.")
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0)
        frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        width, height = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        ok, _ = cap.read()
    finally:
        cap.release()
    if not ok:
        raise CodedError("video_unreadable", "This file is not a video that can be read.")
    if frames < 1 or not math.isfinite(fps) or fps <= 0:
        raise CodedError("video_no_frames", "The video has no frames or no frame rate.")
    return fps, frames, width, height


class VideoStore:
    """Videos of one project (``videos.json`` and the ``videos`` folder)."""

    def __init__(self, project_dir: Path) -> None:
        """Point the store at ``<project_dir>/videos`` and ``<project_dir>/videos.json``.

        Args:
            project_dir: folder of the project.
        """
        self.project_dir = project_dir
        self.folder = project_dir / "videos"
        self.path = project_dir / "videos.json"
        self._lock = _lock_for(self.path)

    def list(self) -> list[VideoInfo]:
        """Every video, in upload order.

        Returns:
            The metadata of each stored video.
        """
        return [VideoInfo(**known_fields(VideoInfo, item)) for item in read_json(self.path, [])]

    def get(self, video_id: str) -> VideoInfo:
        """One video.

        Args:
            video_id: id of the video.

        Returns:
            Its metadata.

        Raises:
            KeyError: unknown id.
        """
        for info in self.list():
            if info.id == video_id:
                return info
        raise KeyError(video_id)

    def file(self, info: VideoInfo) -> Path:
        """Absolute path of the stored video.

        Args:
            info: metadata of the video.

        Returns:
            Its path in the videos folder.

        Raises:
            CodedError: ``video_path_unsafe`` when the stored id or extension could name a file outside the
                videos folder (#1657).
        """
        name = f"{info.id}{info.ext}"
        if not is_safe_name(name):
            raise CodedError(
                "video_path_unsafe",
                "The stored video points outside the project folder.",
                name=info.name[:100],
            )
        return self.folder / name

    def add(self, name: str, ext: str, tmp: Path, video_id: str, size: int) -> VideoInfo:
        """Register a fully written upload (``tmp``, inside the videos folder); moves it into place.

        The same content again returns the existing record and discards ``tmp``.

        Args:
            name: original file name.
            ext: file extension with the dot (it decides the decoder OpenCV uses).
            tmp: the uploaded file, already complete, inside the videos folder.
            video_id: id of the video (the first 16 hex digits of the SHA-256 of its content).
            size: size of the file in bytes.

        Returns:
            The metadata of the video (the existing one when it was already stored).

        Raises:
            ValueError: the file cannot be read as a video (a ``CodedError`` from :func:`probe`; the
                file is removed).
        """
        with self._lock:
            for info in self.list():
                if info.id == video_id:
                    tmp.unlink(missing_ok=True)
                    return info
            # OpenCV picks the decoder from the extension: probe a copy under the final name
            final = self.folder / f"{video_id}{ext}"
            tmp.replace(final)
            try:
                fps, frames, width, height = probe(final)
            except ValueError:
                final.unlink(missing_ok=True)
                raise
            info = VideoInfo(video_id, name, fps, frames, frames / fps, width, height, size, ext)
            write_json(self.path, [i.as_dict() for i in [*self.list(), info]])
            return info

    def delete(self, video_id: str) -> None:
        """Remove a video and its record.

        Args:
            video_id: id of the video (an unknown id changes nothing).
        """
        with self._lock:
            kept = []
            for info in self.list():
                if info.id == video_id:
                    if is_safe_name(f"{info.id}{info.ext}"):  # a file outside the project is never removed
                        self.file(info).unlink(missing_ok=True)
                else:
                    kept.append(info)
            write_json(self.path, [i.as_dict() for i in kept])

    def drop_if_unused(self, video_id: str, tasks: Iterable[Any]) -> bool:
        """Delete the video when no task uses it.

        Args:
            video_id: id of the video.
            tasks: the tasks of the project (their ``source`` says which video they use).

        Returns:
            Whether the video was deleted.
        """
        if any((t.source or {}).get("video") == video_id for t in tasks):
            return False
        self.delete(video_id)
        return True


def resolve_selection(
    info: VideoInfo,
    start: int = 0,
    stop: int | None = None,
    step: int = 1,
    every_seconds: float | None = None,
) -> tuple[int, int, int]:
    """Validate a frame selection.

    Args:
        info: the video.
        start: first frame.
        stop: last frame, included (None = the last frame of the video).
        step: take one frame every ``step`` frames.
        every_seconds: take one frame every this many seconds; when given it replaces ``step``
            (rounded to whole frames, at least 1).

    Returns:
        ``(start, stop, step)`` with the defaults filled in.

    Raises:
        CodedError: ``0 <= start <= stop < frames`` or ``step >= 1`` does not hold.
    """
    stop = info.frames - 1 if stop is None else stop
    if every_seconds is not None:
        if not 0 < every_seconds <= 86_400:  # also refuses NaN and infinity
            raise CodedError(
                "video_seconds_range", "Seconds between frames must be greater than 0 and at most one day."
            )
        step = max(1, round(every_seconds * info.fps))
    if step < 1:
        raise CodedError("video_step_range", "Take one frame every 1 or more frames.")
    if not 0 <= start <= stop < info.frames:
        raise CodedError(
            "video_range_invalid",
            f"The range must satisfy 0 <= start <= end < {info.frames} (frames of the video).",
            frames=info.frames,
        )
    return start, stop, step


def plan(start: int, stop: int, step: int) -> dict[str, int]:
    """How many frames a selection has: ``{frames, step, first, last}``.

    Args:
        start: first frame.
        stop: last frame, included.
        step: take one frame every ``step`` frames.

    Returns:
        The number of frames taken, the step, and the first and last frame taken.
    """
    count = (stop - start) // step + 1
    return {"frames": count, "step": step, "first": start, "last": start + (count - 1) * step}


def check_extraction(info: VideoInfo, frames: int, folder: Path) -> None:
    """Refuse a selection that is too big or would not fit on the disk.

    Frames are written twice while a task is made (a temporary copy, then the project's images),
    so twice the estimated size must be free in ``folder``.

    Args:
        info: the video (its size sets the estimate).
        frames: number of frames the selection takes.
        folder: where the frames will be written (created when missing).

    Raises:
        CodedError: more than ``MAX_TASK_FRAMES`` frames, or not enough free space.
    """
    if frames > MAX_TASK_FRAMES:
        raise CodedError(
            "video_too_many_frames",
            f"This selection has {frames} frames (at most {MAX_TASK_FRAMES} per task): "
            "take one frame every few frames, or a shorter range.",
            frames=frames,
            max=MAX_TASK_FRAMES,
        )
    needed = round(2 * frames * info.width * info.height * JPEG_BYTES_PER_PIXEL)
    folder.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(folder).free
    if needed > free:
        raise CodedError(
            "video_not_enough_disk",
            f"The frames need about {needed // 2**20} MB of free disk space and only {free // 2**20} MB "
            "are free: take fewer frames.",
            needed_mb=needed // 2**20,
            free_mb=free // 2**20,
        )


def extract_frames(
    video: Path,
    start: int,
    stop: int,
    step: int,
    target: Path,
    progress: Progress | None = None,
    skipped: list[int] | None = None,
) -> list[tuple[int, Path]]:
    """Write frames ``start, start+step, ... <= stop`` as JPEG files in ``target``.

    Frames come from :func:`~activelabel.images.video_seek.read_frames`: it seeks past the frames
    before the range when the timestamps of the video allow it, and gives exactly the frames that
    reading in sequence gives. With ``skipped``, a frame nearly equal to the last frame written
    (:mod:`~activelabel.images.video_similar`) is not written and its index is added to ``skipped``.

    Args:
        video: the video file.
        start: first frame.
        stop: last frame, included.
        step: take one frame every ``step`` frames.
        target: existing folder for the files (named by the frame index, ``<index:08d>.jpg``).
        progress: reports progress and checks for cancellation (None = neither).
        skipped: where the frames left out as nearly equal are listed, in order (None = every frame is
            written).

    Returns:
        ``(frame index, file)`` in order; fewer than planned when the file ends early or frames were skipped.

    Raises:
        Cancelled: the job was canceled (the caller removes ``target``).
        ValueError: a frame cannot be encoded as JPEG.
    """
    total = plan(start, stop, step)["frames"]
    written: dict[int, Path] = {}  # a read that starts again gives a frame twice: same file, same place
    last = LastFrame()
    for index, image in read_frames(video, start, stop, step, progress):
        if skipped is not None and _skip_frame(last, index, image, written, skipped):
            if progress is not None:
                progress.update(len(written) + len(skipped), total, "Extracting frames")
            continue
        path = target / f"{index:08d}.jpg"
        # encode in memory and write with Python: cv2.imwrite fails on non-ASCII paths on Windows
        ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
        if not ok:
            raise ValueError(f"Frame {index} could not be saved.")
        path.write_bytes(encoded.tobytes())
        written[index] = path
        if progress is not None:
            progress.update(len(written) + len(skipped or ()), total, "Extracting frames")
    return list(written.items())


def _skip_frame(
    last: LastFrame, index: int, image: Any, written: dict[int, Path], skipped: list[int]
) -> bool:
    """Decide whether a frame read is left out as nearly equal to the last frame written.

    A read that starts again gives its frames again, in the same order: each keeps what was decided for it,
    and a frame written before becomes again the one the next frames are compared with.

    Args:
        last: the last frame written.
        index: the frame read.
        image: its picture (BGR).
        written: the frames written so far.
        skipped: the frames left out so far, in order; a frame left out now is added to it.

    Returns:
        True when the frame is not written.
    """
    if skipped and index <= skipped[-1] and index in skipped:
        return True
    if index in written:
        last.take(image)
        return False
    if last.nearly_equal(image):
        skipped.append(index)
        return True
    return False


def frame_jpeg(video: Path, index: int, width: int = 320) -> bytes:
    """One frame as JPEG, at most ``width`` pixels wide.

    Args:
        video: the video file.
        index: the frame number.
        width: the largest width in pixels (a wider frame is shrunk, keeping its proportions).

    Returns:
        The JPEG bytes (quality 80).

    Raises:
        CodedError: the frame cannot be read or encoded (a ``ValueError``).
    """
    cap = cv2.VideoCapture(str(video))
    try:
        cap.set(cv2.CAP_PROP_POS_FRAMES, index)
        ok, image = cap.read()
    finally:
        cap.release()
    if not ok:
        raise CodedError("frame_unreadable", "This frame cannot be read.")
    rows, cols = image.shape[:2]
    if cols > width:
        image = cv2.resize(image, (width, max(1, round(rows * width / cols))), interpolation=cv2.INTER_AREA)
    ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 80])
    if not ok:
        raise CodedError("frame_unreadable", "This frame cannot be encoded.")
    return bytes(data.tobytes())
