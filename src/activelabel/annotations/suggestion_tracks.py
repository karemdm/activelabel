"""Tracks of the suggestions of a model on the frames of a video, linked by greedy IoU.

Ported from ``labeling/suggestion_tracks.py`` of Continuous Learning. A model guesses each frame of a video
apart from the others, so its pre-annotations carry no identity. Linking gives the suggested boxes of a video
a ``track`` (:attr:`activelabel.labels.model.Label.track`), so accepting one keeps the identity of the object
across frames, interpolation and the synchronization with CVAT use it:

- The frames are those of the video in order (:func:`activelabel.images.manifest.frames_of`: the active frames
  by frame number, then time, then id, so a frame left out of the project does not cut a track).
- On each pair of consecutive frames, the suggested boxes of a frame are matched to what the frame before
  holds: its suggestions (with the track linking gave them) and its reviewed boxes that have a track (a
  person's, or a suggestion accepted before). Every pair of the same class with an IoU of at least
  :data:`LINK_IOU` is a candidate; the pairs are taken highest IoU first and each side is used once, so a
  track never holds two boxes of a frame. A track a reviewed box of the frame already holds is never given to
  one of its suggestions.
- A suggestion matched takes the track of what it matched. One left over keeps the track it already has
  when no other box of the project holds it, so the number of a pending suggestion stays the same from one
  linking to the next while its links do not change (#4479); otherwise it starts a track made here, numbered
  above every CVAT id and after every track made here that a box of the project holds
  (:func:`activelabel.annotations.tracks.next_track`), so it never takes the id of a CVAT track nor the
  number of another track; the push then gives it the id CVAT gives the track.
- The pre-annotation links only the videos of the frames it wrote (``videos`` of :func:`link_suggestions`):
  the suggestions of the other videos stay as they are.

Tracks are for the boxes of a detection (:func:`activelabel.annotations.tracks.interpolate_track`), so only a
detection is linked. Linking writes only the ``track`` of the suggestions: the reviewed labels never change.

:data:`LINK_IOU` is 0.3: the frames kept from a video are often far apart, so an object moves a lot between
two of them, and an IoU of 0.5 would cut the track of anything that moves; 0.3 is the least overlap SORT asks
of a detection to join a track, and the class must be the same too.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import replace

from activelabel.annotations.tracks import next_track
from activelabel.images.manifest import ImageRecord, frames_of
from activelabel.labels.geometry import box_iou
from activelabel.labels.model import Label, is_preannotation
from activelabel.labels.tasks import Task

LINK_IOU = 0.3  # the least IoU that links a suggestion to what the frame before holds (see the module)

Held = tuple[int, Label]  # a track and the box that holds it on a frame
Plan = dict[str, dict[int, int]]  # the track of each suggestion, by image id then place in the labels


def linkable(label: Label) -> bool:
    """Tell whether a label is a suggested box that gets a track.

    Args:
        label: a label of a frame.

    Returns:
        True for a pre-annotation with a box.
    """
    return is_preannotation(label) and bool(label.bbox) and len(label.bbox or []) == 4


def tracked_objects(labels: Sequence[Label]) -> list[Held]:
    """Give the reviewed boxes of a frame that hold a track.

    Args:
        labels: the labels of the frame.

    Returns:
        ``(track, label)`` of each reviewed box with a track, in order.
    """
    return [
        (lb.track, lb)
        for lb in labels
        if lb.track is not None and lb.bbox and len(lb.bbox) == 4 and not is_preannotation(lb)
    ]


def frame_links(before: Sequence[Held], now: Sequence[Label], held: Collection[int]) -> dict[int, int]:
    """Match the suggestions of a frame to what the frame before holds, by greedy IoU.

    Args:
        before: ``(track, label)`` of the frame before: its linked suggestions and its tracked boxes.
        now: the suggested boxes of the frame to link.
        held: the tracks the reviewed boxes of the frame already hold.

    Returns:
        The track each matched suggestion takes, by its position in ``now``.
    """
    pairs: list[tuple[float, int, int]] = []
    for first, (_track, old) in enumerate(before):
        for second, new in enumerate(now):
            if old.label != new.label or not old.bbox or not new.bbox:
                continue
            overlap = box_iou(old.bbox, new.bbox)
            if overlap >= LINK_IOU:
                pairs.append((-overlap, first, second))
    used: set[int] = set()
    taken = set(held)
    found: dict[int, int] = {}
    for _overlap, first, second in sorted(pairs):
        track = before[first][0]
        if first in used or second in found or track in taken:
            continue
        used.add(first)
        taken.add(track)
        found[second] = track
    return found


def link_plan(
    order: Sequence[str],
    images: Mapping[str, list[Label]],
    first_track: int,
    barred: Collection[int] = (),
) -> tuple[Plan, int]:
    """Give every suggested box of a video its track (see the module).

    Args:
        order: the frames of the video in order.
        images: the labels of each image (a frame without labels may be missing).
        first_track: the number the first new track takes.
        barred: the tracks other boxes of the project hold: a suggestion left over keeps its own track only
            when it is not one of these.

    Returns:
        The track of each suggestion, by image id then place in its labels, and the number the next new
        track takes.
    """
    fresh = first_track
    plan: Plan = {}
    before: list[Held] = []
    given = set(barred)
    for image_id in order:
        labels = images.get(image_id, [])
        objects = tracked_objects(labels)
        places = [place for place, lb in enumerate(labels) if linkable(lb)]
        matched = frame_links(before, [labels[p] for p in places], {track for track, _lb in objects})
        tracks: dict[int, int] = {}
        for position, place in enumerate(places):
            track = matched.get(position)
            if track is None:
                track = labels[place].track
                if track is None or track in given:
                    track, fresh = fresh, fresh + 1
            given.add(track)
            tracks[place] = track
        if tracks:
            plan[image_id] = tracks
        before = [*objects, *((tracks[place], labels[place]) for place in places)]
    return plan, fresh


def with_tracks(labels: Sequence[Label], tracks: Mapping[int, int]) -> list[Label]:
    """Give the suggestions of a frame their tracks.

    Args:
        labels: the labels of the frame.
        tracks: the track of each suggestion, by its place in ``labels``.

    Returns:
        The labels in the same order; a label not in ``tracks`` stays as it is.
    """
    return [
        lb if tracks.get(place, lb.track) == lb.track else replace(lb, track=tracks[place])
        for place, lb in enumerate(labels)
    ]


def videos_of(records: Iterable[ImageRecord], videos: Collection[str] | None) -> dict[str, list[ImageRecord]]:
    """Group the frames of the videos to link by video, in one pass over the images.

    Args:
        records: the active images of the project.
        videos: the videos to link, or None for every video.

    Returns:
        The records of each video to link, by video id.
    """
    found: dict[str, list[ImageRecord]] = {}
    for record in records:
        if record.video and (videos is None or record.video in videos):
            found.setdefault(record.video, []).append(record)
    return found


def barred_tracks(images: Mapping[str, list[Label]], linked: Collection[str]) -> set[int]:
    """Give the tracks a suggestion left over may not keep: those held by boxes linking does not give.

    Args:
        images: the labels of each image of the project.
        linked: the frames being linked.

    Returns:
        The tracks of the reviewed boxes of the project and of the suggestions of the frames not linked.
    """
    return {
        lb.track
        for key, labels in images.items()
        for lb in labels
        if lb.track is not None and (key not in linked or not is_preannotation(lb))
    }


def link_suggestions(
    images: dict[str, list[Label]],
    records: Iterable[ImageRecord],
    task: Task,
    videos: Collection[str] | None = None,
) -> list[str]:
    """Link the suggested boxes of the videos of a project into tracks (see the module).

    The caller holds the lock of the annotations and saves them after.

    Args:
        images: the labels of each image of the project; the frames whose tracks change are replaced here.
        records: the active images of the project.
        task: the type of the project: only a detection is linked.
        videos: the videos to link (those of the frames a pre-annotation wrote), or None for every video.

    Returns:
        The frames whose suggestions changed track.
    """
    if task is not Task.DETECTION:
        return []
    grouped = videos_of(records, videos)
    barred = barred_tracks(images, {r.id for frames in grouped.values() for r in frames})
    fresh = next_track(images)
    changed: list[str] = []
    for video in sorted(grouped):
        plan, fresh = link_plan(frames_of(grouped[video], video), images, fresh, barred)
        for image_id, tracks in plan.items():
            barred.update(tracks.values())
            linked = with_tracks(images[image_id], tracks)
            if linked != images[image_id]:
                images[image_id] = linked
                changed.append(image_id)
    return changed


def kept_track(label: Label, reviewed: Sequence[Label]) -> int | None:
    """Give the track a box made from a suggestion keeps when it is accepted.

    Args:
        label: the suggestion accepted.
        reviewed: the reviewed labels the frame has besides it.

    Returns:
        The track of the suggestion, or None when it has none or a reviewed box of the frame already holds it
        (a track never holds two boxes of a frame).
    """
    if label.track is None or any(lb.track == label.track for lb in reviewed):
        return None
    return label.track
