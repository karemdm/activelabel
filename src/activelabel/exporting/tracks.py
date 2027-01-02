"""The frames of each video of a version with the tracks of their boxes, as MOT or CVAT for video 1.1 (#4468).

Ported from the Continuous Learning app (``data/formats/track_files.py``, ``data/formats/mot.py``,
``data/formats/cvat_video.py`` and ``data/export/files.py``). One folder per video in the zip::

    <video>/seqinfo.ini, <video>/img1/000121.jpg..., <video>/gt/gt.txt, <video>/gt/labels.txt    mot
    <video>/annotations.xml, <video>/images/frame_000120.jpg...                                  cvat_video

Unlike the Continuous Learning app, the frames keep the number they have in the original video (MOT from 1,
CVAT for video from 0, as CVAT's own export of a task that takes one frame every ``step``): that is what the
import of annotation files of a video task matches (:mod:`activelabel.annotations.videoformats`), so an export
imported into a project with the same video finds its frames, boxes and tracks again.

A track made in the annotator has an id above every CVAT id (``CVAT_ID_MAX``,
:mod:`activelabel.annotations.tracks`): in the file of a video it takes the next small id after the CVAT
tracks of that video, in the order the tracks first appear, the same in both formats (#4498), so a reader that
keeps a track id as a 32-bit integer reads it.

- **MOT**: one line per box of ``gt/gt.txt``: ``frame,id,left,top,width,height,conf,class,visibility``, the
  box in pixels, ``id`` the track (-1 for a box without one), ``conf`` 1 (also for a box filled by
  interpolation: MOT has no way to say it, and conf 0 is an ignored region), ``class`` the line of
  ``gt/labels.txt`` (from 1). ``seqinfo.ini`` gives the name of the video, its frame rate, ``seqLength``
  (up to its last frame written) and the size of the frames.
- **CVAT for video 1.1**: ``annotations.xml`` with one ``<track id label>`` per track (its id is the track of
  the project), each box ``<box frame outside occluded keyframe xtl ytl xbr ybr>`` in pixels, ``keyframe`` 0
  for a box filled by interpolation, and a box with ``outside="1"`` on the next frame of the video in the
  project where a track leaves it, a frame the version left out included (#4608). A track starts again with a
  keyframe after each ``outside``, and a filled box just before it is a keyframe unless CVAT would hold the
  keyframe before it there as it is, so the file shows no box where the version has none. A track whose class
  changes is cut into one ``<track>`` per class, the later parts taking
  ids after every track. A box without a track goes in the ``<image id=frame>`` of its frame.

Only boxes are written (the labels of a detection version); the parts and folds of the version do not apply:
every frame of the version that comes from a video goes, in the order of the video.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, replace
from pathlib import Path

from activelabel.annotations.tracks import CVAT_ID_MAX
from activelabel.images.manifest import ImageRecord, frame_order
from activelabel.images.video import VideoStore
from activelabel.labels.model import Label

MOT = "mot"
CVAT_VIDEO = "cvat_video"
#: The formats that write the frames of each video with the tracks of their boxes.
TRACK_FORMATS: tuple[str, ...] = (MOT, CVAT_VIDEO)
MOT_IMAGES = "img1"
MOT_GT = "gt/gt.txt"
MOT_LABELS = "gt/labels.txt"
MOT_SEQINFO = "seqinfo.ini"
CVAT_VIDEO_FILE = "annotations.xml"
CVAT_VIDEO_IMAGES = "images"
NO_TRACK = -1
PIXEL_DIGITS = 4  # a box in pixels keeps 4 decimals: the relative box comes back within 1e-6

#: Names Windows cannot create as a file or folder (with or without an extension).
WINDOWS_RESERVED = frozenset(
    {"CON", "PRN", "AUX", "NUL", *(f"COM{n}" for n in range(1, 10)), *(f"LPT{n}" for n in range(1, 10))}
)

#: The boxes of one ``<track>``: (place of the frame in the video, box), in order.
Run = list[tuple[int, Label]]


@dataclass(frozen=True)
class TrackFrame:
    """A frame of a video to write.

    Attributes:
        record: the image of the frame (``frame`` is its index in the video).
        labels: its boxes, with their track.
    """

    record: ImageRecord
    labels: list[Label]

    @property
    def number(self) -> int:
        """The index of the frame in the video (from 0).

        Returns:
            The frame index.
        """
        return int(self.record.frame or 0)


@dataclass(frozen=True)
class TrackVideo:
    """A video to write as a track file.

    Attributes:
        id: the id of the video in the project.
        folder: the folder of the video in the zip (unique in the export).
        name: the file name the video was uploaded with.
        width: the width of its frames in pixels.
        height: the height of its frames in pixels.
        fps: its frame rate (0 when unknown).
        frames: its frames, in the order of the video.
        numbers: the index of every frame of the video in the project, the frames the version left out
            included (empty: only the frames written).
    """

    id: str
    folder: str
    name: str
    width: int
    height: int
    fps: float
    frames: list[TrackFrame]
    numbers: tuple[int, ...] = ()

    def next_frames(self) -> dict[int, int]:
        """The frame that follows each frame of the video in the project (the last one has none).

        Returns:
            ``{frame index: index of the next frame}``, over :attr:`numbers` and the frames written.
        """
        every = sorted(set(self.numbers) | {frame.number for frame in self.frames})
        return dict(zip(every, every[1:], strict=False))

    def pixels(self, label: Label) -> tuple[float, float, float, float]:
        """Give a box in pixels of the frame.

        Args:
            label: a label with a box.

        Returns:
            ``left, top, width, height`` in pixels.
        """
        x, y, w, h = label.bbox or (0.0, 0.0, 0.0, 0.0)
        return x * self.width, y * self.height, w * self.width, h * self.height


def number(value: float, digits: int = PIXEL_DIGITS) -> str:
    """Write a number without trailing zeros.

    Args:
        value: the number.
        digits: the decimals kept.

    Returns:
        ``12.5`` for 12.5000, ``3`` for 3.0.
    """
    text = f"{value:.{digits}f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def frame_file(fmt: str, frame: int, extension: str) -> str:
    """Name the image of a frame inside the folder of its video.

    Args:
        fmt: ``mot`` or ``cvat_video``.
        frame: the index of the frame in the video, from 0.
        extension: the extension of the image file, with its dot.

    Returns:
        ``img1/000001.jpg`` for the frame 0 in MOT, ``images/frame_000000.jpg`` in CVAT for video.
    """
    if fmt == MOT:
        return f"{MOT_IMAGES}/{frame + 1:06d}{extension}"
    return f"{CVAT_VIDEO_IMAGES}/frame_{frame:06d}{extension}"


def boxes_of(labels: list[Label], classes: list[str]) -> list[Label]:
    """Keep the boxes a track file can hold.

    Args:
        labels: the labels of a frame.
        classes: the classes of the version.

    Returns:
        The labels with a box and a class of the version, in order.
    """
    known = set(classes)
    return [lb for lb in labels if lb.bbox is not None and lb.label in known]


def _folder_name(name: str, video_id: str, taken: set[str]) -> str:
    """The folder of a video in the zip: the stem of its name, unique in the export (ignoring case).

    Characters other than letters, digits, ``-``, ``_`` and space become ``_``; a dot becomes ``_`` too and
    spaces at the ends are cut (Windows drops them);
    a Windows reserved name (``CON``, ``NUL``, ``COM1``...) gets a ``_`` after it.

    Args:
        name: the file name of the video.
        video_id: its id (added when the stem is taken already, or when there is no stem).
        taken: the lowercase folders given so far; the result is added to it.

    Returns:
        The folder name.
    """
    stem = "".join(c if c.isalnum() or c in "-_ " else "_" for c in Path(name).stem).strip(" .") or video_id
    if stem.upper() in WINDOWS_RESERVED:
        stem = f"{stem}_"
    folder = stem if stem.lower() not in taken else f"{stem}_{video_id[:8]}"
    taken.add(folder.lower())
    return folder


def track_videos(
    project_dir: Path,
    records: list[ImageRecord],
    labels: dict[str, list[Label]],
    classes: list[str],
    every: Iterable[ImageRecord] = (),
) -> list[TrackVideo]:
    """Group the frames of a version by video, in the order of each video.

    Args:
        project_dir: the folder of the project (its videos give the names and frame rates).
        records: the images of the version; those that are no frame of a video are left out. A frame with no
            number counts as 0 (:func:`activelabel.images.manifest.frame_order`), so it is written, first.
        labels: the labels of the version by image id.
        classes: the classes of the version.
        every: the images of the project, for the frames of each video the version left out (#4608).

    Returns:
        One video per video the frames come from, sorted by name; a frame index met twice (two tasks over the
        same frames, or a frame with no number next to frame 0) is written once, the first in the order of
        :func:`activelabel.images.manifest.frame_order`.
        A video no longer in the project is named by its id (frame rate 0).
    """
    by_video: dict[str, dict[int, ImageRecord]] = defaultdict(dict)
    for record in sorted(records, key=lambda r: frame_order(r.frame, r.time, r.id)):
        if record.video:
            by_video[record.video].setdefault(int(record.frame or 0), record)
    known = {info.id: info for info in VideoStore(project_dir).list()}
    numbers: dict[str, set[int]] = defaultdict(set)
    for record in every:
        if record.video in by_video:
            numbers[record.video].add(int(record.frame or 0))
    found = []
    for video_id, frames in by_video.items():
        info = known.get(video_id)
        first = frames[min(frames)]
        found.append(
            (
                info.name if info else video_id,
                video_id,
                (info.width, info.height, info.fps) if info else (first.width, first.height, 0.0),
                small_tracks(
                    [
                        TrackFrame(frames[n], boxes_of(labels.get(frames[n].id, []), classes))
                        for n in sorted(frames)
                    ]
                ),
            )
        )
    taken: set[str] = set()
    return [
        TrackVideo(
            video_id,
            _folder_name(name, video_id, taken),
            name,
            int(w),
            int(h),
            float(fps),
            items,
            tuple(sorted(numbers[video_id])),
        )
        for name, video_id, (w, h, fps), items in sorted(found, key=lambda v: (v[0].casefold(), v[1]))
    ]


def small_tracks(frames: list[TrackFrame]) -> list[TrackFrame]:
    """Give the tracks made in the annotator small ids in the file of one video (see the module, #4498).

    Args:
        frames: the frames of the video, in order, with their boxes.

    Returns:
        The frames, a track above :data:`CVAT_ID_MAX` taking the next id after the largest CVAT track of the
        video in the order it first appears; the CVAT tracks keep their id.
    """
    tracks = [lb.track for frame in frames for lb in frame.labels if lb.track is not None]
    following = max((t for t in tracks if t <= CVAT_ID_MAX), default=0) + 1
    local = dict.fromkeys(t for t in tracks if t > CVAT_ID_MAX)
    if not local:
        return frames
    new: dict[int | None, int | None] = {track: following + place for place, track in enumerate(local)}
    return [
        TrackFrame(frame.record, [replace(lb, track=new.get(lb.track, lb.track)) for lb in frame.labels])
        for frame in frames
    ]


def mot_gt_text(video: TrackVideo, classes: list[str]) -> str:
    """Build ``gt/gt.txt``.

    Args:
        video: the video with the boxes of its frames.
        classes: the classes of the version (the line of a class in ``gt/labels.txt``).

    Returns:
        One line per box, by frame and then in the order of the boxes of the frame.
    """
    lines = []
    for frame in video.frames:
        for box in frame.labels:
            left, top, width, height = (number(value) for value in video.pixels(box))
            track = NO_TRACK if box.track is None else box.track
            lines.append(
                f"{frame.number + 1},{track},{left},{top},{width},{height},1,{classes.index(box.label) + 1},1"
            )
    return "".join(f"{line}\n" for line in lines)


def mot_files(video: TrackVideo, classes: list[str], extension: str) -> dict[str, str]:
    """Build the text files of the MOT sequence of a video.

    Args:
        video: the video with the boxes of its frames.
        classes: the classes of the version.
        extension: the extension of the frame images, with its dot.

    Returns:
        The text of ``gt/gt.txt``, ``gt/labels.txt`` and ``seqinfo.ini``, by path inside the video's folder.
    """
    last = video.frames[-1].number + 1 if video.frames else 0
    info = {
        "name": video.name,
        "imDir": MOT_IMAGES,
        "frameRate": number(video.fps, 3),
        "seqLength": str(last),
        "imWidth": str(video.width),
        "imHeight": str(video.height),
        "imExt": extension,
    }
    lines = ["[Sequence]\n", *(f"{key}={value}\n" for key, value in info.items())]
    return {
        MOT_GT: mot_gt_text(video, classes),
        MOT_LABELS: "".join(f"{name}\n" for name in classes),
        MOT_SEQINFO: "".join(lines),
    }


def track_runs(video: TrackVideo) -> tuple[list[tuple[int, Run]], list[Run]]:
    """Cut the boxes of a video into the ``<track>`` elements of the file.

    Args:
        video: the video with the boxes of its frames.

    Returns:
        ``(id, boxes)`` of each ``<track>`` (a track keeps its id while its class stays; a part after a change
        of class and a second box of a track on a frame take the next ids after every track), and the boxes
        without a track (one run per frame, for its ``<image>``).
    """
    tracked: dict[int, Run] = defaultdict(list)
    extra: list[Run] = []
    alone: list[Run] = []
    for position, frame in enumerate(video.frames):
        single: Run = []
        for box in frame.labels:
            if box.track is None:
                single.append((position, box))
            elif tracked[box.track] and tracked[box.track][-1][0] == position:
                extra.append([(position, box)])
            else:
                tracked[box.track].append((position, box))
        if single:
            alone.append(single)
    found: list[tuple[int, Run]] = []
    for track in sorted(tracked):
        parts: list[Run] = []
        for position, box in tracked[track]:
            if not parts or parts[-1][-1][1].label != box.label:
                parts.append([])
            parts[-1].append((position, box))
        found.append((track, parts[0]))
        extra.extend(parts[1:])
    following = max(tracked, default=-1) + 1
    found.extend((following + index, run) for index, run in enumerate(extra))
    return found, alone


def _box(
    parent: ET.Element, video: TrackVideo, frame: int, box: Label, outside: bool = False, key: bool = True
) -> None:
    """Write one ``<box>`` of a ``<track>`` or an ``<image>``.

    Args:
        parent: the ``<track>`` or the ``<image>``.
        video: the video (the size of its frames).
        frame: the index of the frame in the video.
        box: the box.
        outside: True for the box that ends the track on this frame.
        key: whether the box of a track is a keyframe (an ``outside`` box always is).
    """
    left, top, width, height = video.pixels(box)
    values = {
        "frame": str(frame),
        "outside": "1" if outside else "0",
        "occluded": "0",
        "keyframe": "1" if key or outside else "0",
    }
    if parent.tag != "track":
        values = {"label": box.label, "occluded": "0", "source": "manual"}
    corners = {
        "xtl": number(left),
        "ytl": number(top),
        "xbr": number(left + width),
        "ybr": number(top + height),
        "z_order": "0",
    }
    ET.SubElement(parent, "box", {**values, **corners})


def _track(root: ET.Element, video: TrackVideo, track_id: int, run: Run) -> None:
    """Write one ``<track>``: its boxes and an ``outside`` box where it leaves the video (see the module).

    Args:
        root: the ``<annotations>`` element.
        video: the video.
        track_id: the id of the track.
        run: its boxes, in order.
    """
    element = ET.SubElement(
        root, "track", {"id": str(track_id), "label": run[0][1].label, "source": "manual"}
    )
    after = video.next_frames()
    frames = [video.frames[position].number for position, _ in run]
    held: Label | None = None  # the last keyframe, which CVAT holds up to an ``outside`` box
    for index, (_, box) in enumerate(run):
        frame = frames[index]
        following = after.get(frame)
        starts = index == 0 or after.get(frames[index - 1]) != frame
        ends = index + 1 == len(run) or frames[index + 1] != following
        key = not box.interpolated or starts or (ends and not _held(video, held, box))
        _box(element, video, frame, box, key=key)
        held = box if key else held
        if ends and following is not None:
            _box(element, video, following, box, outside=True)


def _held(video: TrackVideo, held: Label | None, box: Label) -> bool:
    """Whether a box is the keyframe CVAT holds, as written in the file.

    Args:
        video: the video (the size of its frames).
        held: the last keyframe of the track, or None.
        box: the box.

    Returns:
        True when both write the same corners.
    """
    if held is None:
        return False
    return [number(v) for v in video.pixels(held)] == [number(v) for v in video.pixels(box)]


def _meta(root: ET.Element, video: TrackVideo, classes: list[str], stamp: str) -> None:
    """Write the ``<meta><task>`` of the file: the video, its size and the labels.

    Args:
        root: the ``<annotations>`` element.
        video: the video.
        classes: the classes of the version.
        stamp: the time of the export, ISO 8601 UTC.
    """
    meta = ET.SubElement(root, "meta")
    task = ET.SubElement(meta, "task")
    values = {
        "name": video.name,
        "size": str(len(video.frames)),
        "mode": "interpolation",
        "overlap": "0",
        "created": stamp,
        "updated": stamp,
    }
    for tag, text in values.items():
        ET.SubElement(task, tag).text = text
    labels = ET.SubElement(task, "labels")
    for name in classes:
        label = ET.SubElement(labels, "label")
        ET.SubElement(label, "name").text = name
        ET.SubElement(label, "type").text = "rectangle"
        ET.SubElement(label, "attributes")
    size = ET.SubElement(task, "original_size")
    ET.SubElement(size, "width").text = str(video.width)
    ET.SubElement(size, "height").text = str(video.height)
    ET.SubElement(task, "source").text = video.name
    ET.SubElement(meta, "dumped").text = stamp


def cvat_video_text(video: TrackVideo, classes: list[str], stamp: str) -> str:
    """Build ``annotations.xml`` (CVAT for video 1.1, see the module).

    Args:
        video: the video with the boxes of its frames.
        classes: the classes of the version (the labels of the task).
        stamp: the time of the export, ISO 8601 UTC.

    Returns:
        The XML text (UTF-8 declaration, indented).
    """
    root = ET.Element("annotations")
    ET.SubElement(root, "version").text = "1.1"
    _meta(root, video, classes, stamp)
    runs, alone = track_runs(video)
    for track_id, run in runs:
        _track(root, video, track_id, run)
    for run in alone:
        frame = video.frames[run[0][0]]
        image = ET.SubElement(
            root,
            "image",
            {
                "id": str(frame.number),
                "name": f"frame_{frame.number:06d}",
                "width": str(video.width),
                "height": str(video.height),
            },
        )
        for _, box in run:
            _box(image, video, frame.number, box)
    ET.indent(root)
    return '<?xml version="1.0" encoding="utf-8"?>\n' + ET.tostring(root, encoding="unicode") + "\n"


def common_extension(video: TrackVideo) -> str:
    """The extension most of the frames of a video have (the first in the order of the video on a tie).

    Args:
        video: the video with its frames.

    Returns:
        The extension with its dot, ``.jpg`` when no frame has one.
    """
    counts = Counter(
        Path(frame.record.file).suffix for frame in video.frames if Path(frame.record.file).suffix
    )
    return counts.most_common(1)[0][0] if counts else ".jpg"


def track_texts(video: TrackVideo, fmt: str, classes: list[str], stamp: str) -> dict[str, str]:
    """The text files of one video in a track format.

    Args:
        video: the video with the boxes of its frames.
        fmt: ``mot`` or ``cvat_video``.
        classes: the classes of the version.
        stamp: the time of the export, ISO 8601 UTC.

    Returns:
        Path in the zip (under the video's folder) to text.
    """
    if fmt == MOT:
        files = mot_files(video, classes, common_extension(video))
    else:
        files = {CVAT_VIDEO_FILE: cvat_video_text(video, classes, stamp)}
    return {f"{video.folder}/{path}": text for path, text in files.items()}
