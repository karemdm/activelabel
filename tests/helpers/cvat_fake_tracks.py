"""Tracks in the fake CVAT: one track per job it crosses (#4424), and the edits of a person in CVAT.

CVAT stores annotations by job. A track sent to ``/api/tasks/{id}/annotations`` (``PUT``, or ``PATCH`` with
``action=create``) is sliced by the jobs of the task, as ``AnnotationIR._slice_track`` of CVAT does, and
each piece is stored in its job with an id of its own:

* a piece keeps the keyframes inside its job, without the ``outside`` ones at its start;
* when the object is visible on the first frame of the job and that frame is no keyframe, the shape the
  track shows there becomes the first keyframe of the piece;
* when the track has a keyframe after the job and the shape it shows on the last frame of the job differs
  from the last keyframe of the piece, that shape becomes a keyframe too.

Nothing is stored after the last frame of the job, and the read of a job shows its pieces as stored. The
read of the whole task joins the jobs as ``TrackManager._modify_unmatched_object`` of CVAT does (overlap 0):
a piece whose last keyframe is not ``outside`` gets a copy of it, ``outside``, on the first frame of the next
job (#4447); the last job adds nothing. With an ``overlap`` between jobs, CVAT joins the pieces again when
the task is read; the fake keeps such a track whole instead (the same, for the adapter).
"""

from __future__ import annotations

import copy
from typing import Any

from cvat_fake_validator import Validator

LINEAR = ("rectangle", "points")  # types whose points move linearly between keyframes


def _shown(keys: list[dict[str, Any]], frame: int) -> dict[str, Any] | None:
    """The shape a track shows on a frame (a keyframe, or interpolated between two), None when hidden.

    Args:
        keys: The keyframes of the track, in frame order.
        frame: The task frame.

    Returns:
        A copy of the shape with ``frame`` set, or None when the object is not visible there.
    """
    before = [k for k in keys if k["frame"] <= frame]
    if not before or before[-1]["outside"]:
        return None
    a = before[-1]
    after = [k for k in keys if k["frame"] > frame]
    shape = {**copy.deepcopy(a), "frame": frame}
    b = after[0] if after else None
    if a["frame"] == frame or b is None or b["outside"] or a["type"] not in LINEAR:
        return shape
    if len(a["points"]) == len(b["points"]):
        t = (frame - a["frame"]) / (b["frame"] - a["frame"])
        shape["points"] = [x + (y - x) * t for x, y in zip(a["points"], b["points"], strict=True)]
    return shape


def _piece(track: dict[str, Any], start: int, stop: int) -> dict[str, Any] | None:
    """The part of a track CVAT keeps in the job over task frames ``start``..``stop``.

    Args:
        track: The normalized track (keyframes in frame order).
        start: The first frame of the job.
        stop: The last frame of the job.

    Returns:
        The track of the job (without ``id``), or None when it has no keyframe there.
    """
    keys = track["shapes"]
    inside = [copy.deepcopy(k) for k in keys if start <= k["frame"] <= stop]
    while inside and inside[0]["outside"]:
        inside.pop(0)
    first = _shown(keys, start)
    if first is not None and (not inside or inside[0]["frame"] != start):
        inside.insert(0, first)
    last = _shown(keys, stop)
    later = any(k["frame"] > stop for k in keys)
    if last is not None and later and inside and inside[-1]["frame"] != stop:
        if inside[-1]["points"] != last["points"]:
            inside.append(last)
    if not inside:
        return None
    return {**copy.deepcopy(track), "frame": inside[0]["frame"], "shapes": inside}


def split_by_jobs(
    tracks: list[dict[str, Any]], jobs: list[tuple[int, int]], overlap: int
) -> list[dict[str, Any]]:
    """The tracks as CVAT stores them: each one cut into one track per job it crosses.

    Args:
        tracks: Normalized tracks written to the whole task.
        jobs: ``(start, stop)`` task frames of each annotation job, in order.
        overlap: The ``overlap`` of the task; above 0 the tracks are kept whole.

    Returns:
        The tracks to store (each gets an id of its own when stored).
    """
    if overlap or len(jobs) < 2:
        return tracks
    out: list[dict[str, Any]] = []
    for track in tracks:
        pieces = [_piece(track, start, stop) for start, stop in jobs]
        out += [p for p in pieces if p is not None]
    return out


def close_pieces(
    tracks: list[dict[str, Any]], jobs: list[tuple[int, int]], overlap: int
) -> list[dict[str, Any]]:
    """The stored tracks as the read of the whole task shows them: each piece ends with its job.

    Args:
        tracks: The stored tracks (one per job it crosses, see :func:`split_by_jobs`).
        jobs: ``(start, stop)`` task frames of each annotation job, in order.
        overlap: The ``overlap`` of the task; above 0 the tracks are kept whole and nothing is added.

    Returns:
        Copies of the tracks; a piece held by one job that is not the last one, whose last keyframe is not
        ``outside``, ends with a copy of that keyframe, ``outside``, on the first frame of the next job.
    """
    out = copy.deepcopy(tracks)
    if overlap or len(jobs) < 2:
        return out
    for track in out:
        keys = track["shapes"]
        if not keys or keys[-1]["outside"]:
            continue
        first, last = keys[0]["frame"], keys[-1]["frame"]
        held = [n for n, (start, stop) in enumerate(jobs) if start <= first and last <= stop]
        if held and held[0] + 1 < len(jobs):
            keys.append({**copy.deepcopy(keys[-1]), "frame": jobs[held[0] + 1][0], "outside": True})
    return out


class TrackEdits:
    """Edits of tracks a person makes in CVAT (mixed into ``FakeCvatServer``, which has the state)."""

    tasks: dict[int, Any]
    anns: dict[int, dict[str, Any]]
    labels: dict[int, dict[str, Any]]

    def _validator(self, task: Any, frames: range, ids_ok: bool) -> Validator:
        raise NotImplementedError  # the server's own

    def edit_track(self, task_id: int, track_id: int, frame: int, **changes: Any) -> None:
        """Change (or add) the keyframe of a track on ``frame``, as the CVAT editor does.

        Args:
            task_id: the task.
            track_id: the track id.
            frame: the task frame of the keyframe.
            **changes: the keyframe fields to set (``points``, ``outside``, ``occluded``, ``rotation`` ...).
        """
        task = self.tasks[task_id]
        ann = self.anns[task_id]
        track = next(t for t in ann["tracks"] if t["id"] == track_id)
        keys = {s["frame"]: s for s in track["shapes"]}
        base = keys.get(frame) or {
            "type": track["shapes"][0]["type"],
            "frame": frame,
            "points": track["shapes"][0]["points"],
        }
        keys[frame] = {**base, **changes, "frame": frame}
        raw = {**track, "shapes": [keys[f] for f in sorted(keys)], "frame": min(keys)}
        item = self._validator(task, range(0, task.size), True).track(raw, "track")
        ann["tracks"][ann["tracks"].index(track)] = item
        ann["version"] += 1

    def edit_track_attribute(
        self, task_id: int, track_id: int, name: str, value: str, frame: int | None = None
    ) -> None:
        """Set an attribute of a track: on the track when the spec is immutable, else on a keyframe.

        Args:
            task_id: the task.
            track_id: the track id.
            name: the attribute name (a spec of the track's label).
            value: the new value (text).
            frame: the task frame of the keyframe that gets a mutable attribute (its other fields stay).
        """
        task = self.tasks[task_id]
        ann = self.anns[task_id]
        track = next(t for t in ann["tracks"] if t["id"] == track_id)
        spec = next(a for a in self.labels[track["label_id"]]["attributes"] if a["name"] == name)
        entry = {"spec_id": spec["id"], "value": value}
        if spec["mutable"]:
            keys = {s["frame"]: s for s in track["shapes"]}
            key = keys[track["shapes"][0]["frame"] if frame is None else frame]
            key["attributes"] = [a for a in key["attributes"] if a["spec_id"] != spec["id"]] + [entry]
            raw = {**track, "shapes": [keys[f] for f in sorted(keys)]}
        else:
            kept = [a for a in track["attributes"] if a["spec_id"] != spec["id"]]
            raw = {**track, "attributes": [*kept, entry]}
        item = self._validator(task, range(0, task.size), True).track(raw, "track")
        ann["tracks"][ann["tracks"].index(track)] = item
        ann["version"] += 1
