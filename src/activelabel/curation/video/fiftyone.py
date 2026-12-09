"""The project's videos as a FiftyOne video dataset, for FiftyOne's video views (#628, docs/VIDEO.md).

The project's dataset is an image dataset, one sample per frame, and stays the one everything else uses.
FiftyOne's video views (``to_frames``, ``to_clips``) only work on a **video** dataset, so the frames are also
published as one: the dataset ``<project dataset>-videos`` has one sample per stored video (its file, with the
FPS, size and frame count ActiveLabel already knows, so nothing is probed) whose frames are the frames
ActiveLabel extracted (FiftyOne frame number = video frame + 1, the frame image as ``filepath``, the labels
copied from the project's dataset). Nothing is extracted again: ``to_frames`` uses those images.

Saved views: :data:`FRAMES_VIEW` (``to_frames``: the frames as images), :data:`OBJECTS_VIEW` (``to_clips`` of
the clips with objects of any class) and one :data:`CLASS_VIEW_PREFIX` ``<class>`` per class (only that
class's labels shown). The clips are the ones of :func:`activelabel.curation.video.clips.object_clips`, the
same the Curation step lists, passed to ``to_clips`` as frame ranges: the frames of a task are usually
sparse (one in N), which FiftyOne's own run detection would cut into one clip per frame.
"""

from __future__ import annotations

import hashlib
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from activelabel.core.optional import F, fo
from activelabel.curation.video import clips as video_clips
from activelabel.images.manifest import ImageRecord
from activelabel.images.video import VideoInfo, VideoStore
from activelabel.labels.model import Label

VIDEO_SUFFIX = "-videos"
VIEW_PREFIX = "video - "
FRAMES_VIEW = f"{VIEW_PREFIX}frames"
OBJECTS_VIEW = f"{VIEW_PREFIX}clips with objects"
CLASS_VIEW_PREFIX = f"{VIEW_PREFIX}clips - "
FINGERPRINT_INFO = "activelabel_fingerprint"  # dataset info: what the dataset was last built from
MIME = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm"}

Support = list[
    list[tuple[int, int]]
]  # per video sample, the (first, last) FiftyOne frame numbers of its clips


def video_dataset_name(frames_name: str) -> str:
    """Name of the video dataset that goes with a project's (image) dataset.

    Args:
        frames_name: name of the project's dataset.

    Returns:
        ``<frames_name>-videos``.
    """
    return f"{frames_name}{VIDEO_SUFFIX}"


def _metadata(info: VideoInfo) -> fo.VideoMetadata:
    """FiftyOne metadata of a stored video, from what ActiveLabel recorded when it was added.

    Args:
        info: the video.

    Returns:
        The metadata (no file probing).
    """
    return fo.VideoMetadata(
        size_bytes=info.size_bytes,
        mime_type=MIME.get(info.ext.lower(), "video/*"),
        frame_width=info.width,
        frame_height=info.height,
        frame_rate=info.fps,
        total_frame_count=info.frames,
        duration=info.duration,
    )


def _fingerprint(videos: list[tuple[VideoInfo, list[ImageRecord]]], labels: Mapping[str, list[Label]]) -> str:
    """Hash of what the video dataset is built from (videos, frames, their status and labels).

    Args:
        videos: each video with its frames in order.
        labels: labels by image id.

    Returns:
        A hex digest.
    """
    digest = hashlib.sha256()
    for info, frames in videos:
        digest.update(repr(info).encode())
        for record in frames:
            digest.update(repr((record.id, record.status, record.frame, labels.get(record.id, []))).encode())
    return digest.hexdigest()


def _sample(
    info: VideoInfo, path: Path, frames: list[ImageRecord], copied: Mapping[str, dict[str, Any]]
) -> Any:
    """The video sample of one video, with a frame per extracted frame the project's dataset has.

    Args:
        info: the video.
        path: its file.
        frames: its frames in order (any status).
        copied: per image id, the frame fields to copy (``filepath`` and the label fields).

    Returns:
        The sample (a frame used by two tasks of the video is added once).
    """
    sample = fo.Sample(filepath=str(path), metadata=_metadata(info), video=info.id, video_name=info.name)
    used: set[int] = set()
    for record in frames:
        if record.frame is None or record.id not in copied or record.frame + 1 in used:
            continue
        used.add(record.frame + 1)
        sample.frames[record.frame + 1] = fo.Frame(
            image_id=record.id, status=record.status, **copied[record.id]
        )
    return sample


def _support(order: list[str], clips: Mapping[str, list[video_clips.ObjectClip]]) -> Support:
    """The frame ranges of some clips, per video sample.

    Args:
        order: video id of each sample, in dataset order.
        clips: clips by video id.

    Returns:
        For each sample, the ``(first, last)`` FiftyOne frame numbers of its clips (clips of unknown frames
        left out).
    """
    return [
        [
            (c.first + 1, c.last + 1)
            for c in clips.get(video, [])
            if c.first is not None and c.last is not None
        ]
        for video in order
    ]


def _save_views(
    dataset: fo.Dataset,
    by_video: Mapping[str, list[ImageRecord]],
    labels: Mapping[str, list[Label]],
    fields: list[str],
) -> None:
    """Save the frames view, the view of the clips with objects and one view per class (old ones deleted).

    Args:
        dataset: the video dataset.
        by_video: frames of each published video, in order.
        labels: labels by image id.
        fields: the label fields of the frames (a class view shows only that class in each of them).
    """
    for old in dataset.list_saved_views():
        if old.startswith(VIEW_PREFIX):
            dataset.delete_saved_view(old)
    dataset.save_view(FRAMES_VIEW, dataset.to_frames(), description="Frames of the videos")
    order = dataset.values("video")
    every = {v: video_clips.object_clips(frames, labels, by_class=False) for v, frames in by_video.items()}
    support = _support(order, every)
    if any(support):
        dataset.save_view(OBJECTS_VIEW, dataset.to_clips(support), description="Clips with objects")
    per_class: dict[str, dict[str, list[video_clips.ObjectClip]]] = {}
    for video, frames in by_video.items():
        for clip in video_clips.object_clips(frames, labels):
            per_class.setdefault(clip.label, {}).setdefault(video, []).append(clip)
    for name, clips in sorted(per_class.items()):
        support = _support(order, clips)
        if not any(support):
            continue
        view = dataset.to_clips(support)
        for field in fields:  # after to_clips: the clips are built from the whole frames
            view = view.filter_labels(f"frames.{field}", F("label") == name, only_matches=False)
        dataset.save_view(f"{CLASS_VIEW_PREFIX}{name}", view, description=f"Clips with {name}")


def publish(
    frames_dataset: fo.Dataset,
    project_dir: Path,
    records: list[ImageRecord],
    labels: Mapping[str, list[Label]],
    fields: tuple[str, ...],
) -> fo.Dataset | None:
    """Create or refresh the video dataset of a project from its (image) dataset.

    Only videos whose file is stored and whose frames are in the project's dataset are published; with
    none, the video dataset is deleted. Nothing is rewritten when the videos, frames and labels are the same
    as at the last build.

    Args:
        frames_dataset: the project's dataset (one sample per image, with ``image_id``).
        project_dir: the project folder (its video store).
        records: the images of the project (any status).
        labels: labels and pre-annotations by image id.
        fields: label fields of the project's dataset copied onto the frames.

    Returns:
        The video dataset, or None when the project has no video to publish.
    """
    store = VideoStore(project_dir)
    known = {info.id: info for info in store.list()}
    by_video = {
        video: frames
        for video, frames in video_clips.group_by_video(records).items()
        if video in known and store.file(known[video]).is_file()
    }
    name = video_dataset_name(frames_dataset.name)
    if not by_video:
        if fo.dataset_exists(name):
            fo.delete_dataset(name)
        return None
    dataset = fo.load_dataset(name) if fo.dataset_exists(name) else fo.Dataset(name, persistent=True)
    videos = [(known[video], frames) for video, frames in by_video.items()]
    fingerprint = _fingerprint(videos, labels)
    if dataset.info.get(FINGERPRINT_INFO) == fingerprint and len(dataset):
        return dataset
    present = [f for f in fields if frames_dataset.has_sample_field(f)]
    columns = frames_dataset.values(["image_id", "filepath", *present])
    copied = {
        row[0]: dict(zip(["filepath", *present], row[1:], strict=True)) for row in zip(*columns, strict=True)
    }
    dataset.clear()
    dataset.add_samples([_sample(info, store.file(info), frames, copied) for info, frames in videos])
    _save_views(dataset, by_video, labels, [f for f in present if dataset.has_frame_field(f)])
    dataset.info = {**dataset.info, FINGERPRINT_INFO: fingerprint}
    dataset.save()
    return dataset
