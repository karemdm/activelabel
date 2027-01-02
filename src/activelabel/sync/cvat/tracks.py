"""CVAT tracks, interpolation and the merge of edited frames."""

from __future__ import annotations

import copy
from collections.abc import Sequence
from dataclasses import replace
from typing import Any

from activelabel.labels.model import Label
from activelabel.labels.provenance import person_boxes_win
from activelabel.sync.cvat.attributes import AttributeMap
from activelabel.sync.cvat.shapes import bounding_box, labels_to_cvat, moved_shape, shape_to_label

TRACKABLE = ("rectangle", "polygon", "points")  # shape types that tracks read/write
INTERPOLATED = ("rectangle", "points")  # types CVAT interpolates linearly between keyframes
_NOT_TRACK_FIELDS = ("label_id", "group", "source")  # of a plain shape, not kept in a track keyframe
_SAME = 1e-6  # relative tolerance to call two geometries equal when writing tracks
_SAME_PX = 0.5  # how far, in pixels, a filled box may be from what CVAT shows and still not be a keyframe


def _between(a: dict[str, Any], b: dict[str, Any] | None, t: float) -> list[float]:
    """Points at fraction ``t`` (0..1) from keyframe ``a`` to the next keyframe ``b``.

    Rectangles and points are interpolated linearly, like CVAT; every other type (polygons) keeps the
    points of ``a`` (approximation: CVAT also interpolates polygons, but only when both keyframes
    have matching points, which is not guaranteed here). The ``rotation`` of rectangles is interpolated
    the short way round, see :func:`_turn_between`.

    Args:
        a: The keyframe the interval starts at (CVAT shape, points in pixels).
        b: The next keyframe, or None when there is none.
        t: How far between ``a`` and ``b``, from 0 (at ``a``) to 1 (at ``b``).

    Returns:
        The flat list of points, in pixels.
    """
    pa = [float(v) for v in a.get("points") or []]
    if b is None or b.get("outside") or a.get("type") not in INTERPOLATED or b.get("type") != a.get("type"):
        return pa
    pb = [float(v) for v in b.get("points") or []]
    if len(pa) != len(pb):
        return pa
    return [x + (y - x) * t for x, y in zip(pa, pb, strict=True)]


def _turn_between(a: dict[str, Any], b: dict[str, Any] | None, t: float) -> float:
    """``rotation`` at fraction ``t`` from keyframe ``a`` to keyframe ``b``, the short way round.

    Args:
        a: The keyframe the interval starts at.
        b: The next keyframe, or None when there is none.
        t: How far between ``a`` and ``b``, from 0 to 1.

    Returns:
        The angle in degrees, in ``[0, 360)``.
    """
    ra = float(a.get("rotation") or 0)
    if b is None or b.get("outside") or a.get("type") != "rectangle" or b.get("type") != "rectangle":
        return ra
    step = (float(b.get("rotation") or 0) - ra + 180) % 360 - 180
    return (ra + step * t) % 360


def track_frames(track: dict[str, Any], count: int) -> dict[int, tuple[dict[str, Any], bool]]:
    """Where a CVAT track is visible: ``{frame: (shape, is_keyframe)}`` for the frames ``0..count-1``.

    * a keyframe is the shape as it is; frames between two keyframes are interpolated (rectangles and
      points linearly; polygons use the previous keyframe's points);
    * a keyframe with ``outside`` hides the object from that frame until the next keyframe that is not
      outside, and a keyframe followed by an outside one holds its shape until then;
    * after the last keyframe the object continues with the last shape, unless it is outside.

    Args:
        track: A CVAT track (``shapes`` are its keyframes).
        count: Number of frames of the task.

    Returns:
        For each frame where the object is visible, its shape (points in pixels) and whether the
        frame is a keyframe.
    """
    by_frame = {int(s["frame"]): s for s in track.get("shapes") or [] if int(s.get("frame", -1)) >= 0}
    keys = [by_frame[f] for f in sorted(by_frame)]
    out: dict[int, tuple[dict[str, Any], bool]] = {}
    for i, a in enumerate(keys):
        b = keys[i + 1] if i + 1 < len(keys) else None
        first = int(a["frame"])
        end = int(b["frame"]) if b is not None else count
        if a.get("outside"):
            continue
        for f in range(first, min(end, count)):
            if f == first:
                out[f] = (a, True)
            else:
                t = (f - first) / (end - first)
                shape = {**a, "frame": f, "points": _between(a, b, t), "outside": False}
                if a.get("rotation") or (b or {}).get("rotation"):  # 0 in ``a`` still turns towards ``b``
                    shape["rotation"] = _turn_between(a, b, t)
                out[f] = (shape, False)
    return out


def filled_frames(shown: dict[int, tuple[dict[str, Any], bool]]) -> set[int]:
    """The frames CVAT fills in a box track: they are ``interpolated`` here (#4448, #4482).

    A frame of a rectangle track that is not a keyframe is filled by CVAT: between two keyframes, and the
    frames that hold a keyframe after the last one or before an ``outside`` one. CVAT's own export of a
    video writes them with ``keyframe="0"``, which the import of CVAT for video 1.1 reads the same way.

    Args:
        shown: What the track shows, from :func:`track_frames`.

    Returns:
        The task frames whose box is not a keyframe.
    """
    return {f for f, (shape, key) in shown.items() if not key and shape.get("type") == "rectangle"}


def job_end(track: dict[str, Any], jobs: Sequence[tuple[int, int]], count: int) -> int:
    """The number of frames a track of the task can show: it ends with the job of its last keyframe.

    CVAT keeps each track in a job, and a track written to the whole task is cut into one track per job it
    crosses (#4424); the piece of a job is not shown in the next one, even when its last keyframe is not
    ``outside``. Give the result to :func:`track_frames` as ``count``.

    Args:
        track: A CVAT track.
        jobs: The ``(start, stop)`` task frames of each annotation job; empty when unknown.
        count: Number of frames of the task.

    Returns:
        The frames ``0..n-1`` the track can show: up to the last frame of the job (of the last job, when
        jobs overlap) that holds its last keyframe; ``count`` when no job holds it.
    """
    frames = [int(s["frame"]) for s in track.get("shapes") or [] if int(s.get("frame", -1)) >= 0]
    stops = [stop for start, stop in jobs if frames and start <= max(frames) <= stop]
    return min(count, max(stops) + 1) if stops else count


def trackable(track: dict[str, Any], ids: dict[str, int]) -> str | None:
    """Shape type of a track this module can read and write (None: skeleton, other types, no id).

    Args:
        track: A CVAT track.
        ids: CVAT label id of each class name (the classes the project knows).

    Returns:
        ``rectangle``, ``polygon`` or ``points``; None when the track cannot be handled.
    """
    if track.get("id") is None or track.get("elements") or track.get("label_id") not in ids.values():
        return None
    kinds = {s.get("type") for s in track.get("shapes") or []}
    kind = next(iter(kinds)) if len(kinds) == 1 else None
    return kind if kind in TRACKABLE else None


def track_groups(tracks: list[dict[str, Any]]) -> dict[int, list[int]]:
    """The polygon tracks that are the parts of one object: same class and CVAT ``group`` (#649).

    Such tracks are read as one object per frame (the polygons of the tracks visible there, in the order of
    their ids) whose ``Label.track`` is the smallest id of the group, and that object is written back into
    them (see :func:`_split_parts`).

    Args:
        tracks: CVAT tracks that can be read (see :func:`trackable`).

    Returns:
        For each polygon track with a ``group`` above 0, the ids of the tracks of its group, sorted.
    """
    found: dict[tuple[Any, int], list[int]] = {}
    for tr in tracks:
        group = int(tr.get("group") or 0)
        if group and {s.get("type") for s in tr.get("shapes") or []} == {"polygon"}:
            found.setdefault((tr.get("label_id"), group), []).append(int(tr["id"]))
    return {tid: sorted(ids) for ids in found.values() for tid in ids}


def _close(x: Any, y: Any) -> bool:
    """Whether two values (numbers or nested lists of numbers) are equal within ``_SAME``.

    Args:
        x: A number, a list or any other value.
        y: The value to compare with.

    Returns:
        True when equal (numbers closer than ``_SAME``, lists element by element).
    """
    if isinstance(x, list) and isinstance(y, list):
        return len(x) == len(y) and all(_close(p, q) for p, q in zip(x, y, strict=True))
    if isinstance(x, (int, float)) and isinstance(y, (int, float)):
        return abs(float(x) - float(y)) <= _SAME
    return bool(x == y)


def _same_geometry(a: Label, b: Label) -> bool:
    """Whether two labels have the same box, polygons and keypoints (within ``_SAME``).

    Args:
        a: The first label.
        b: The second label.

    Returns:
        True when the geometry is the same.
    """
    return all(_close(getattr(a, f), getattr(b, f)) for f in ("bbox", "polygons", "keypoints"))


def _ring_label(lb: Label, ring: list[list[float]], track: int | None) -> Label:
    """One part of an object as a label of its own.

    Args:
        lb: The object.
        ring: One of its polygon rings.
        track: The track id the part goes in.

    Returns:
        A copy of ``lb`` with only that ring, its box and ``track``.
    """
    return replace(
        lb, polygons=[ring], bbox=bounding_box([p[0] for p in ring], [p[1] for p in ring]), track=track
    )


def _split_parts(
    lb: Label,
    info: dict[Any, tuple[dict[str, Any], str, dict[int, tuple[dict[str, Any], bool]]]],
    groups: dict[int, list[int]],
    frame: int,
    names: dict[int, str],
) -> tuple[list[Label], list[Label]]:
    """A tracked object of several polygon parts as one label per part, each with its track (#649).

    The parts go, in order, into the tracks of the object's group (:func:`track_groups`) visible on the
    frame (by id, the order :meth:`CvatRemote.items` reads them in), then into its hidden ones; the label's
    own track comes first when it is not the smallest id of the group. A visible track of the group left
    without a part is hidden on that frame, like any track missing from the frame (:func:`write_tracks`).

    Args:
        lb: A label of the frame.
        info: The tracks that can be written, by id: ``(track, shape type, track_frames)``.
        groups: The polygon tracks of each group (:func:`track_groups`).
        frame: Index of the frame.
        names: The class name of each CVAT label id.

    Returns:
        ``(labels, extra)``: the labels to write into existing tracks (``[lb]`` itself when it is not an
        object of a polygon track of its class, or has holes: it goes as a mask, see #1663), and the parts
        left over, which need new tracks of the group (their ``track`` is the label's).
    """
    found = info.get(lb.track) if lb.track is not None else None
    if (
        found is None
        or lb.holes
        or found[1] != "polygon"
        or lb.label.casefold() != names[found[0]["label_id"]].casefold()
    ):
        return [lb], []
    track = int(found[0]["id"])
    rings = [ring for ring in lb.polygons or [] if len(ring) >= 3]
    members = groups.get(track, [track])
    if len(rings) < 2 and len(members) < 2:
        return [lb], []
    order = [t for t in members if frame in info[t][2]] + [t for t in members if frame not in info[t][2]]
    if track != members[0]:
        order = [track] + [t for t in order if t != track]
    parts = [_ring_label(lb, ring, t) for ring, t in zip(rings, order, strict=False)]
    return parts, [_ring_label(lb, ring, track) for ring in rings[len(order) :]]


def _new_track(
    head: dict[str, Any],
    keys: dict[int, dict[str, Any]],
    count: int,
    attrs: AttributeMap | None,
    shown: set[int] | None = None,
) -> dict[str, Any]:
    """A new CVAT track: a part added to a tracked object (#649), or a track made here (#4362).

    Args:
        head: Its ``label_id`` and ``group`` (for a part, the track of the object, its ``group`` set already).
        keys: The keyframe shape on each of its keyframes (from :func:`labels_to_cvat`).
        count: Number of frames of the task.
        attrs: The project attributes on the CVAT labels, or None: immutable values go in the track, the
            others in its keyframes.
        shown: The frames where the object is visible (its keyframes and the frames CVAT fills from them);
            None when only its keyframes are. The first of them is a keyframe.

    Returns:
        The track to create: a keyframe on each of those frames, and an ``outside`` one right after a frame
        whose next frame does not show the object (with the shape of the keyframe before it, which CVAT
        holds until then).
    """
    lid = head["label_id"]
    fixed: list[dict[str, Any]] = []
    shapes: dict[int, dict[str, Any]] = {}
    for f, shape in keys.items():
        fixed, movable = attrs.split(lid, shape["attributes"]) if attrs is not None else ([], [])
        shapes[f] = {k: v for k, v in shape.items() if k not in _NOT_TRACK_FIELDS} | {"attributes": movable}
    visible = set(shapes) if shown is None else shown
    held: dict[str, Any] | None = None
    for f in sorted(visible):
        held = shapes.get(f, held)
        if held is not None and f + 1 < count and f + 1 not in visible:
            shapes[f + 1] = {**held, "frame": f + 1, "outside": True}
    ordered = [shapes[f] for f in sorted(shapes)]
    return {
        "frame": ordered[0]["frame"],
        "label_id": lid,
        "group": head["group"],
        "source": "manual",
        "shapes": ordered,
        "attributes": fixed,
    }


def _local_box(
    lb: Label,
    ids: dict[str, int],
    frame: int,
    w: int,
    h: int,
    specs: dict[int, int] | None,
    attrs: AttributeMap | None,
) -> dict[str, Any] | None:
    """The CVAT rectangle of a box of a track made here, or None when the label is not such a box.

    Args:
        lb: A label with a ``track`` that is not a track of the task.
        ids: CVAT label id of each class name.
        frame: Index of the frame.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        specs: Id of the :data:`VISIBILITY` attribute of each CVAT label that has one.
        attrs: The project attributes on the CVAT labels, or None when the project has none.

    Returns:
        The rectangle shape (points in pixels), or None for a polygon, a pose or a class CVAT does not have.
    """
    if not lb.bbox or lb.polygons or lb.keypoints:
        return None
    shapes = labels_to_cvat([lb], ids, frame, w, h, specs, attrs=attrs)[0]
    return shapes[0] if len(shapes) == 1 and shapes[0]["type"] == "rectangle" else None


def _local_track(
    boxes: dict[int, tuple[Label, dict[str, Any]]], count: int, attrs: AttributeMap | None
) -> dict[str, Any] | None:
    """The CVAT track of the boxes of one track made here (one class), or None when it has no keyframe.

    Its keyframes are the boxes that are not ``interpolated``: CVAT fills the frames between them with the
    same linear rule (:func:`_between`) and holds a keyframe until the next ``outside`` one, so the
    interpolated boxes are not sent. An interpolated box CVAT would not show as it is (before the first
    keyframe, or off what CVAT fills there: a box followed from a keyframe, #4497) is sent as a keyframe
    too, and an ``outside`` keyframe follows each frame whose next frame has no box of the track. A box
    filled after the last keyframe, or just before a frame without a box, that CVAT holds as it is stays no
    keyframe (#4606), so a pull reads it back as ``interpolated``, like the import of CVAT for video.

    Args:
        boxes: Each box of the track on the updated frames and its rectangle, by frame.
        count: Number of frames of the task.
        attrs: The project attributes on the CVAT labels, or None when the project has none.

    Returns:
        The track to create, or None when every box is interpolated.
    """
    keys = {f: shape for f, (lb, shape) in boxes.items() if not lb.interpolated}
    if not keys:
        return None
    lo = min(keys)
    keys.update({f: shape for f, (_, shape) in boxes.items() if f < lo})
    head = {"label_id": next(iter(keys.values()))["label_id"], "group": 0}
    track = _new_track(head, keys, count, attrs, set(boxes))
    for _ in boxes:  # each pass adds keyframes, so it ends
        now = track_frames(track, count)
        off = {f: shape for f, (_, shape) in boxes.items() if f not in keys and not _shows(now.get(f), shape)}
        if not off:
            break
        keys.update(off)
        track = _new_track(head, keys, count, attrs, set(boxes))
    return track


def _add_local_tracks(
    tracks: list[dict[str, Any]],
    plain: dict[int, list[Label]],
    made: dict[tuple[int, str], dict[int, tuple[Label, dict[str, Any]]]],
    count: int,
    attrs: AttributeMap | None,
) -> None:
    """Append the CVAT track of each track made here; the boxes of one without a keyframe stay plain.

    Args:
        tracks: The CVAT tracks of the task, the new ones appended.
        plain: The labels left to write as plain shapes, by frame (completed here).
        made: The boxes of each track made here and class, by frame, with their rectangles.
        count: Number of frames of the task.
        attrs: The project attributes on the CVAT labels, or None when the project has none.
    """
    for boxes in made.values():
        track = _local_track(boxes, count, attrs)
        if track is not None:
            tracks.append(track)
            continue
        for f, (lb, _) in boxes.items():
            plain[f].append(lb)


def _writable(
    tracks: list[dict[str, Any]], ids: dict[str, int], count: int, jobs: Sequence[tuple[int, int]]
) -> dict[Any, tuple[dict[str, Any], str, dict[int, tuple[dict[str, Any], bool]]]]:
    """The tracks of the task this module can write, with what each one shows.

    Args:
        tracks: The CVAT tracks of the task.
        ids: CVAT label id of each class name.
        count: Number of frames of the task.
        jobs: The ``(start, stop)`` task frames of each annotation job (see :func:`job_end`).

    Returns:
        ``{id: (track, shape type, track_frames)}`` for each track :func:`trackable` accepts.
    """
    out: dict[Any, tuple[dict[str, Any], str, dict[int, tuple[dict[str, Any], bool]]]] = {}
    for tr in tracks:
        kind = trackable(tr, ids)
        if kind:
            out[tr["id"]] = (tr, kind, track_frames(tr, job_end(tr, jobs, count)))
    return out


def write_tracks(
    tracks: list[dict[str, Any]],
    per: dict[int, list[Label]],
    ids: dict[str, int],
    frames: list[dict[str, Any]],
    specs: dict[int, int] | None = None,
    attrs: AttributeMap | None = None,
    first_group: int = 1,
    jobs: Sequence[tuple[int, int]] = (),
) -> dict[int, list[Label]]:
    """Write the tracked labels of the updated frames into ``tracks`` (in place).

    Args:
        tracks: The CVAT tracks of the task; changed in place, and new tracks (without ``id``) appended.
        per: The new labels of each updated frame, by frame index.
        ids: CVAT label id of each class name.
        frames: The frames of the task (``width`` and ``height`` in pixels), see
            :func:`activelabel.sync.cvat.api.meta_frames`.
        specs: Id of the :data:`VISIBILITY` attribute of each CVAT label that has one.
        attrs: The project attributes on the CVAT labels, or None when the project has none.
        first_group: A CVAT ``group`` no shape or track of the task uses (for a tracked object that gets a
            second part); the next ones follow.
        jobs: The ``(start, stop)`` task frames of each annotation job of the task: a track of the task
            shows only up to the end of the job of its last keyframe (:func:`job_end`); empty when unknown.

    Returns:
        The labels of every updated frame that are left to write as plain shapes (no track, a track
        that is gone or cannot take them: another class or geometry type).

    * A tracked label that differs from what the track shows on that frame becomes a keyframe there
      (replacing the keyframe of that frame or inserted between the others). Frames between keyframes
      are interpolated again by CVAT, so editing one frame moves its neighbors as in CVAT's editor.
    * A track visible on a frame but missing from the new labels of that frame gets an ``outside``
      keyframe there (and a keyframe on the frame before when that one was interpolated).
    * When such an edit changes whether the next frame shows the object, a keyframe at the next frame
      (outside, or the shape it had) keeps the rest of the track as it was.
    * Attributes (#702): a value of an attribute that is immutable in CVAT goes in the ``attributes`` of the
      track (the label's value wins for the whole track); one that is mutable differs on a frame like a
      geometry does, and makes that frame a keyframe holding the new value.
    * Tracks made here (#4362): the boxes of a ``track`` the task does not have become a new CVAT track per
      class (:func:`_local_track`): its keyframes are the boxes that are not ``interpolated``; when all of
      them are, they stay plain shapes. Their numbers are above every CVAT id (#4424), and CVAT cuts such a
      track into one track per job it crosses. An interpolated box of a track of the task is no keyframe
      unless CVAT would show another box there (:func:`_pin_filled`: a box followed from a keyframe).
    * Objects of several parts (#649): a tracked object whose polygon has several parts is one polygon
      track per part, all in one CVAT ``group`` (:func:`track_groups`). Each part is written into its track
      (:func:`_split_parts`); a part added here starts a new track of the group (the object's track joins a
      fresh group when it had none), and a part removed here hides its track on that frame.
    * A frame where a track has a box of a person and an interpolated box keeps the box of the person as the
      track's box there, as a version does (:func:`~activelabel.labels.provenance.person_boxes_win`, #4607):
      the interpolated one is not sent.
    """
    count = len(frames)
    names = {v: k for k, v in ids.items()}
    info = _writable(tracks, ids, count, jobs)
    groups = track_groups([tr for tr, _, _ in info.values()])
    edits: dict[Any, dict[int, dict[str, Any] | None]] = {tid: {} for tid in info}
    born: dict[tuple[Any, int], dict[int, dict[str, Any]]] = {}  # (object's track, part) -> new keyframes
    plain: dict[int, list[Label]] = {}
    made: dict[tuple[int, str], dict[int, tuple[Label, dict[str, Any]]]] = {}  # (track, class) -> boxes
    filled: dict[Any, dict[int, dict[str, Any]]] = {}  # the interpolated boxes of each track of the task
    for frame, labels in per.items():
        labels = person_boxes_win(labels)  # a filled box of a track that a person also boxed there (#4607)
        w, h = int(frames[frame]["width"]), int(frames[frame]["height"])
        attached: set[Any] = set()
        rest: list[Label] = []
        pieces: list[Label] = []
        for lb in labels:
            parts, extra = _split_parts(lb, info, groups, frame, names)
            pieces += parts
            for n, part in enumerate(extra):
                born.setdefault((part.track, n), {})[frame] = labels_to_cvat(
                    [part], ids, frame, w, h, attrs=attrs
                )[0][0]
        for lb in pieces:
            box = _local_box(lb, ids, frame, w, h, specs, attrs) if lb.track not in (None, *info) else None
            if box and frame not in (boxes := made.setdefault((int(lb.track or 0), lb.label.casefold()), {})):
                boxes[frame] = (lb, box)
                continue
            found = info.get(lb.track) if lb.track is not None and lb.track not in attached else None
            shapes = labels_to_cvat([lb], ids, frame, w, h, specs, attrs=attrs)[0] if found else []
            if found is None or not shapes:
                rest.append(lb)
                continue
            tr, kind, shown = found
            if shapes[0]["type"] != kind or lb.label.casefold() != names[tr["label_id"]].casefold():
                rest.append(lb)
                continue
            attached.add(lb.track)
            current = shown.get(frame)
            spec = (specs or {}).get(tr["label_id"])
            keyframe = _keyframe(shapes[0], current[0] if current else None, frame, w, h, spec)
            if lb.interpolated:  # CVAT fills that frame from the keyframes around it, see _pin_filled
                filled.setdefault(lb.track, {})[frame] = keyframe
                continue
            old = shape_to_label(current[0], lb.label, w, h, spec) if current else None
            changed = old is None or not _same_geometry(old, lb)
            if attrs is not None and shapes[0]["label_id"] == tr["label_id"]:
                lid = tr["label_id"]
                fixed, movable = attrs.split(lid, shapes[0]["attributes"])
                shown_attrs = current[0].get("attributes") or [] if current else []
                if attrs.effective(lid, fixed, False) != attrs.effective(
                    lid, tr.get("attributes") or [], False
                ):
                    tr["attributes"] = attrs.merged(lid, tr.get("attributes") or [], lid, fixed)
                if attrs.effective(lid, movable, True) != attrs.effective(lid, shown_attrs, True):
                    changed = True
                keyframe["attributes"] = attrs.keyframe(lid, movable, shown_attrs, spec)
            if changed:
                edits[lb.track][frame] = keyframe
        plain[frame] = rest
        for tid, (_, _, shown) in info.items():
            if tid not in attached and frame in shown:
                edits[tid][frame] = None
    _add_local_tracks(tracks, plain, made, count, attrs)
    _write_edits(info, edits, filled, jobs, count)
    _add_parts(tracks, info, born, first_group, count, attrs)
    return plain


def _add_parts(
    tracks: list[dict[str, Any]],
    info: dict[Any, tuple[dict[str, Any], str, dict[int, tuple[dict[str, Any], bool]]]],
    born: dict[tuple[Any, int], dict[int, dict[str, Any]]],
    first_group: int,
    count: int,
    attrs: AttributeMap | None,
) -> None:
    """Append a new track for each part added here to a tracked object (#649), in the object's group.

    Args:
        tracks: The CVAT tracks of the task, the new ones appended.
        info: The tracks of the task this module writes (from :func:`_writable`).
        born: The keyframes of each new part, by ``(object's track, part)``.
        first_group: A CVAT ``group`` nothing of the task uses, for an object's track that has none yet.
        count: Number of frames of the task.
        attrs: The project attributes on the CVAT labels, or None when the project has none.
    """
    for (tid, _), keys in born.items():
        head = info[tid][0]
        if not int(head.get("group") or 0):
            head["group"] = first_group
            first_group += 1
        tracks.append(_new_track(head, keys, count, attrs))


def _keyframe(
    new: dict[str, Any], shown: dict[str, Any] | None, frame: int, w: int, h: int, spec: int | None
) -> dict[str, Any]:
    """The keyframe written for an edited label: only the geometry changes, as for a plain shape.

    Args:
        new: The shape built from the edited label.
        shown: What the track shows on that frame (a keyframe or an interpolated shape), or None.
        frame: Index of the frame.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        spec: Id of the :data:`~activelabel.sync.cvat.attributes.VISIBILITY` attribute of the label, or None.

    Returns:
        The keyframe: ``occluded``, ``z_order``, ``rotation`` (when the box was only moved) and attributes
        come from ``shown`` (:func:`~activelabel.sync.cvat.shapes.moved_shape`), the geometry from ``new``.
    """
    base = new if shown is None else {**moved_shape(shown, new, w, h, spec), "frame": frame, "outside": False}
    return {k: v for k, v in base.items() if k not in _NOT_TRACK_FIELDS and k != "id"}


def _shows(shown: tuple[dict[str, Any], bool] | None, shape: dict[str, Any]) -> bool:
    """Whether CVAT shows a rectangle on a frame within :data:`_SAME_PX` of a box.

    Args:
        shown: What the track shows on that frame (from :func:`track_frames`), or None when it hides it.
        shape: The rectangle of the box (points in pixels).

    Returns:
        True when the track shows the box there.
    """
    if shown is None:
        return False
    have = [float(v) for v in shown[0].get("points") or []]
    want = [float(v) for v in shape.get("points") or []]
    return len(have) == len(want) and all(abs(a - b) <= _SAME_PX for a, b in zip(have, want, strict=True))


def _pin_filled(
    track: dict[str, Any],
    old: dict[int, tuple[dict[str, Any], bool]],
    edit: dict[int, dict[str, Any] | None],
    filled: dict[int, dict[str, Any]],
    count: int,
) -> None:
    """Make a keyframe of each interpolated box that the track would not show as it is after the edits.

    A box filled between keyframes here is the box CVAT fills there, so it stays no keyframe; a box followed
    from a keyframe (:mod:`activelabel.annotations.follow`, #4497) is off the straight line between the
    keyframes, or past the last one, so CVAT would show another box and it is written as a keyframe.

    Args:
        track: The CVAT track (not changed).
        old: What the track showed before, from :func:`track_frames`.
        edit: The keyframe edits of the track (completed here).
        filled: The keyframe each interpolated box of the track would be, by frame.
        count: Number of frames the track can show.
    """
    for _ in filled:  # each pass adds keyframes, so it ends
        trial = {"shapes": copy.deepcopy(track.get("shapes") or [])}
        _apply_edits(trial, old, edit, count)
        now = track_frames(trial, count)
        off = {f: shape for f, shape in filled.items() if f not in edit and not _shows(now.get(f), shape)}
        if not off:
            return
        edit.update(off)


def _write_edits(
    info: dict[Any, tuple[dict[str, Any], str, dict[int, tuple[dict[str, Any], bool]]]],
    edits: dict[Any, dict[int, dict[str, Any] | None]],
    filled: dict[Any, dict[int, dict[str, Any]]],
    jobs: Sequence[tuple[int, int]],
    count: int,
) -> None:
    """Apply the keyframe edits of each track of the task, with its interpolated boxes CVAT would not show.

    Args:
        info: The tracks of the task this module writes (from :func:`_writable`).
        edits: The keyframe edits of each track.
        filled: The keyframe each interpolated box of a track would be, by track and frame.
        jobs: The ``(start, stop)`` task frames of each annotation job.
        count: Number of frames of the task.
    """
    for tid, edit in edits.items():
        end = job_end(info[tid][0], jobs, count)
        _pin_filled(info[tid][0], info[tid][2], edit, filled.get(tid, {}), end)
        if edit:
            _apply_edits(info[tid][0], info[tid][2], edit, end)


def _apply_edits(
    track: dict[str, Any],
    old: dict[int, tuple[dict[str, Any], bool]],
    edit: dict[int, dict[str, Any] | None],
    count: int,
) -> None:
    """Apply keyframe edits to a track (in place) and keep the rest of the track as it was.

    Args:
        track: The CVAT track; its ``shapes`` and ``frame`` are replaced.
        old: What the track showed before, from :func:`track_frames`.
        edit: New keyframe shape (points in pixels) per edited frame, or None to hide the object there.
        count: Number of frames of the task.
    """
    keys = {int(s["frame"]): s for s in track.get("shapes") or [] if int(s.get("frame", -1)) >= 0}
    for f, shape in edit.items():
        keys[f] = shape if shape is not None else {**old[f][0], "frame": f, "outside": True}
    for f, shape in edit.items():  # the frame before keeps its shape instead of holding the one before it
        if shape is None and f - 1 in old and f - 1 not in keys:
            keys[f - 1] = {**old[f - 1][0], "frame": f - 1, "outside": False}
    new = track_frames({"shapes": list(keys.values())}, count)
    for f in sorted(edit):
        n = f + 1
        if n >= count or n in keys or (n in new) == (n in old):
            continue
        keys[n] = {**old[n][0], "frame": n, "outside": False} if n in old else {**new[n][0], "outside": True}
    track["shapes"] = [keys[f] for f in sorted(keys)]
    track["frame"] = min(keys)
