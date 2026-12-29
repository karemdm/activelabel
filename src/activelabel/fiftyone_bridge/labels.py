"""FiftyOne labels -> internal labels (the inverse of ``fiftyone_bridge.fields._ground_truth``).

FiftyOne is not imported here: labels are recognized by their class name, so the module is
cheap to import and easy to test with stand-in objects.

Labels of ``ground_truth`` are read as reviewed labels (no score). Labels of the pre-annotation field
(``predictions``, #701) are read with ``scored=True``: each keeps its ``confidence`` as the score and the
saved model that made it (:data:`MODEL_ATTRIBUTE`), so they stay pre-annotations in the project.

The other attributes of a FiftyOne label whose name can be a project attribute (#702, see
:func:`activelabel.labels.attributes.is_attribute_name`) are read as the label's attribute values, as they
are: the review keeps only those the project defines (:func:`activelabel.sync.diff.clean_indexed`).
"""

from __future__ import annotations

import hashlib
import json
import math
from typing import Any

from activelabel.annotations.links import label_hash
from activelabel.labels.attributes import is_attribute_name
from activelabel.labels.geometry import points_box, pose_box
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

DECIMALS = 6
#: Attribute of a FiftyOne label that holds the saved model (``m1``...) of a pre-annotation.
MODEL_ATTRIBUTE = "activelabel_model"
#: Attribute of a FiftyOne keypoint set that marks a pose box adjusted by hand (#3373): FiftyOne has
#: no box for keypoints, the bridge keeps it aside (``box``) and this says it no longer follows the
#: points.
BOX_FIXED_ATTRIBUTE = "activelabel_box_fixed"
#: Attribute of a FiftyOne polyline that holds how many of its last rings are holes (#1663): a ``Polyline``
#: has rings but no holes, so the holes of a polygon are written after its rings and counted here.
HOLES_ATTRIBUTE = "activelabel_holes"


def _r(value: float) -> float:
    """Round a coordinate to :data:`DECIMALS` decimals.

    Args:
        value: the number to round.

    Returns:
        The rounded float.
    """
    return round(float(value), DECIMALS)


def _is_nan(value: Any) -> bool:
    """Whether a value is missing: None, NaN or not a number.

    Args:
        value: the value to test.

    Returns:
        True when it is missing.
    """
    try:
        return value is None or math.isnan(float(value))
    except (TypeError, ValueError):
        return True


def _track(value: Any) -> int | None:
    """FiftyOne object-tracking ``index`` -> track id (None when it has none).

    Args:
        value: a FiftyOne label that may have an ``index``.

    Returns:
        The track id, or None.
    """
    index = getattr(value, "index", None)
    return None if index is None or _is_nan(index) else int(index)


def _tags(value: Any) -> list[str] | None:
    """Tags of a FiftyOne label (None when it has none).

    Args:
        value: a FiftyOne label that may have ``tags``.

    Returns:
        The tags in their order, each once, or None.
    """
    tags = [str(t) for t in getattr(value, "tags", None) or [] if str(t).strip()]
    return list(dict.fromkeys(tags)) or None


def _attributes(value: Any) -> dict[str, str | float | bool] | None:
    """The attribute values of a FiftyOne label: its fields that can be project attributes (#702).

    Args:
        value: a FiftyOne label (its ``field_names``; a stand-in object without them: its own attributes).

    Returns:
        ``{name: value}`` of the fields holding a text, a number or a bool (an integer is read as a float;
        None and NaN are left out), or None when there are none.
    """
    names = getattr(value, "field_names", None)
    if names is None:
        names = list(vars(value))
    out: dict[str, str | float | bool] = {}
    for name in names:
        if not is_attribute_name(name):
            continue
        found = getattr(value, name, None)
        if isinstance(found, (bool, str)):
            out[name] = found
        elif isinstance(found, (int, float)) and not _is_nan(found):
            out[name] = float(found)
    return out or None


def _keep_id(ids: list[str] | None, value: Any) -> None:
    """Note the FiftyOne id of a label that was read (when the caller asked for the ids).

    Args:
        ids: the list the ids go into, or None when they are not wanted.
        value: the FiftyOne label that was read.
    """
    if ids is not None:
        ids.append(str(getattr(value, "id", "") or ""))


def _scored(value: Any, scored: bool) -> dict[str, Any]:
    """The score and model of a pre-annotation read from the pre-annotation field.

    Args:
        value: a FiftyOne label (its ``confidence``, one per point for a pose, and :data:`MODEL_ATTRIBUTE`).
        scored: whether the label comes from the pre-annotation field; otherwise nothing is read.

    Returns:
        ``{"score", "model"}`` (None when the label has none), or an empty dict when ``scored`` is False.
    """
    if not scored:
        return {}
    confidence = getattr(value, "confidence", None)
    if isinstance(confidence, (list, tuple)):  # a pose has one confidence per point: the first known one
        confidence = next((c for c in confidence if not _is_nan(c)), None)
    model = getattr(value, MODEL_ATTRIBUTE, None)
    return {
        "score": None if confidence is None or _is_nan(confidence) else float(confidence),
        "model": str(model) if model else None,
    }


def _classification(value: Any, scored: bool = False) -> list[Label]:
    """Labels of a ``Classification`` or ``Classifications`` (the first one).

    Args:
        value: the FiftyOne label.
        scored: read the score and model too (the label comes from the pre-annotation field).

    Returns:
        One label without geometry, or an empty list when there is no class.
    """
    if type(value).__name__ == "Classifications":
        items = list(value.classifications or [])
        value = items[0] if items else None
    if value is None or not getattr(value, "label", None):
        return []
    return [
        Label(str(value.label), tags=_tags(value), attributes=_attributes(value), **_scored(value, scored))
    ]


def _detections(
    value: Any, notes: dict[str, int], ids: list[str] | None = None, scored: bool = False
) -> list[Label]:
    """Labels of a ``Detections`` value: those with a class and a box.

    Args:
        value: the ``Detections`` label.
        notes: counters; ``mask_only`` is increased for each detection that has a mask.
        ids: when given, gets the FiftyOne id of each label read, in the same order.
        scored: read the score and model too (the labels come from the pre-annotation field).

    Returns:
        One label with a box per detection.
    """
    out: list[Label] = []
    for det in value.detections or []:
        if not det.label or det.bounding_box is None:
            continue
        box = [_r(v) for v in det.bounding_box]
        if getattr(det, "mask", None) is not None:
            _note(notes, "mask_only")  # kept as a box: masks are not converted
        out.append(
            Label(
                str(det.label),
                bbox=box,
                track=_track(det),
                tags=_tags(det),
                attributes=_attributes(det),
                **_scored(det, scored),
            )
        )
        _keep_id(ids, det)
    return out


def _note(notes: dict[str, int], code: str) -> None:
    """Count one note.

    Args:
        notes: counters by code.
        code: the note to count.
    """
    notes[code] = notes.get(code, 0) + 1


def _polylines(
    value: Any, notes: dict[str, int], ids: list[str] | None = None, scored: bool = False
) -> list[Label]:
    """Labels of a ``Polylines`` value: those with a class and a ring of at least 3 points.

    ``closed`` and ``filled`` are not read when a ring has 3 points or more: the App gives a polyline
    drawn in it ``closed=False, filled=False`` unless the label schema says otherwise, and every label of a
    segmentation project is a polygon, so such a ring is a polygon (closed implicitly). A polyline that is
    neither closed nor filled and has no ring of 3 points is a line, not a polygon: it is left out and noted
    (``open_polyline``). A ring of fewer than 3 points of another polyline is left out and noted
    (``polygon_too_few_points``); the polyline is kept when it has other rings. The last rings counted by
    :data:`HOLES_ATTRIBUTE` are the holes of the polygon (#1663).

    Args:
        value: the ``Polylines`` label.
        notes: counters; ``open_polyline`` and ``polygon_too_few_points`` are increased once per polyline.
        ids: when given, gets the FiftyOne id of each label read, in the same order.
        scored: read the score and model too (the labels come from the pre-annotation field).

    Returns:
        One label with polygons and their bounding box per usable polyline.
    """
    out: list[Label] = []
    for poly in value.polylines or []:
        if not poly.label:
            continue
        points = list(poly.points or [])
        cut = _hole_count(poly, len(points))
        holes = [[[_r(x), _r(y)] for x, y in ring] for ring in points[len(points) - cut :] if len(ring) >= 3]
        points = points[: len(points) - cut]
        rings = [[[_r(x), _r(y)] for x, y in ring] for ring in points if len(ring) >= 3]
        if not rings and not getattr(poly, "closed", False) and not getattr(poly, "filled", False):
            _note(notes, "open_polyline")
            continue
        if len(rings) < len(points):
            _note(notes, "polygon_too_few_points")
        if not rings:
            continue
        flat = [p for ring in rings for p in ring]
        out.append(
            Label(
                str(poly.label),
                bbox=[_r(v) for v in points_box(flat)],
                polygons=rings,
                holes=holes or None,
                track=_track(poly),
                tags=_tags(poly),
                attributes=_attributes(poly),
                **_scored(poly, scored),
            )
        )
        _keep_id(ids, poly)
    return out


def _hole_count(poly: Any, rings: int) -> int:
    """How many of the last rings of a FiftyOne polyline are holes (:data:`HOLES_ATTRIBUTE`).

    Args:
        poly: the ``Polyline``.
        rings: how many rings it has.

    Returns:
        The count it holds, or 0 when it has none or it would leave no ring that is not a hole.
    """
    found = getattr(poly, HOLES_ATTRIBUTE, None)
    if isinstance(found, bool) or not isinstance(found, (int, float)) or _is_nan(found):
        return 0
    count = int(found)
    return count if 0 < count < rings else 0


def _inside(inner: list[float], outer: list[float]) -> bool:
    """Whether box ``inner`` ``[x, y, w, h]`` lies within box ``outer`` (small rounding allowed).

    Args:
        inner: the box to test ``[x, y, w, h]``.
        outer: the box that should contain it ``[x, y, w, h]``.

    Returns:
        True when ``inner`` is inside ``outer``.
    """
    eps = 1e-4
    return (
        inner[0] >= outer[0] - eps
        and inner[1] >= outer[1] - eps
        and inner[0] + inner[2] <= outer[0] + outer[2] + eps
        and inner[1] + inner[3] <= outer[1] + outer[3] + eps
    )


def _keypoints(value: Any, ids: list[str] | None = None, scored: bool = False) -> list[Label]:
    """Labels of a ``Keypoints`` value, restoring visibility and the original box kept by the bridge.

    The box kept stays while it still holds the visible points; a box adjusted by hand
    (:data:`BOX_FIXED_ATTRIBUTE`, #3373) then stays fixed. Otherwise (points moved out of it, or no
    box kept) the box is the points' with the annotator's margin
    (:func:`~activelabel.labels.geometry.pose_box`, #3444), as the annotator and the CVAT sync make it.

    Args:
        value: the ``Keypoints`` label.
        ids: when given, gets the FiftyOne id of each label read, in the same order.
        scored: read the score and model too (the labels come from the pre-annotation field).

    Returns:
        One label per keypoint set with its points ``[x, y, visibility]``.
    """
    out: list[Label] = []
    for kp in value.keypoints or []:
        if not kp.label:
            continue
        points: list[list[float]] = []
        sent = list(getattr(kp, "visibility", None) or [])  # written by fiftyone_bridge
        for i, (x, y) in enumerate(kp.points or []):
            if _is_nan(x) or _is_nan(y):
                points.append([0.0, 0.0, 0.0])
            else:  # an occluded point (1) stays occluded; a new or restored point is visible (2)
                points.append([_r(x), _r(y), 1.0 if i < len(sent) and sent[i] == 1 else 2.0])
        visible = [p[:2] for p in points if p[2] > 0]
        tight = points_box(visible) if visible else None
        kept = getattr(kp, "box", None)  # the original box (a pose box is often larger than its points)
        restored = bool(tight and kept and len(kept) == 4 and _inside(tight, [float(v) for v in kept]))
        # moved points (or no box kept): the box of the points with the annotator's margin (#3444)
        box = pose_box(points) if not (restored and kept) else [float(v) for v in kept]
        box = [_r(v) for v in box] if box else None
        out.append(
            Label(
                str(kp.label),
                bbox=box,
                keypoints=points,
                box_fixed=True if restored and getattr(kp, BOX_FIXED_ATTRIBUTE, None) else None,
                track=_track(kp),
                tags=_tags(kp),
                attributes=_attributes(kp),
                **_scored(kp, scored),
            )
        )
        _keep_id(ids, kp)
    return out


def labels_and_notes(
    value: Any, task: Task, ids: list[str] | None = None, scored: bool = False
) -> tuple[list[Label], dict[str, int]]:
    """Like :func:`labels_from_fo`, plus notes on shapes that were changed or left out to be read.

    Notes: ``mask_only`` (a detection mask kept as its box), ``open_polyline`` (a line that is not closed
    nor filled and has no ring of 3 points, left out) and ``polygon_too_few_points`` (a ring of fewer than 3
    points, left out).

    Args:
        value: the FiftyOne label field value, a ``{target: value}`` dict (regression), or None.
        task: task of the project (classification keeps one label).
        ids: when given, gets the FiftyOne id of each label returned, in the same order (none for a
            classification: its labels are compared by class only).
        scored: the value is the pre-annotation field: each label keeps its ``confidence`` as ``score`` and
            its saved model (:data:`MODEL_ATTRIBUTE`) as ``model``.

    Returns:
        The labels and the notes.

    Raises:
        ValueError: unsupported label type.
    """
    notes: dict[str, int] = {}
    if value is None:
        return [], notes
    if isinstance(value, dict):  # regression: {target: value}, see fiftyone_bridge.truth_of
        return [Label(str(t), value=float(v)) for t, v in value.items() if not _is_nan(v)], notes
    kind = type(value).__name__
    if kind in ("Classification", "Classifications"):
        labels = _classification(value, scored)
    elif kind == "Detections":
        labels = _detections(value, notes, ids, scored)
    elif kind == "Polylines":
        labels = _polylines(value, notes, ids, scored)
    elif kind == "Keypoints":
        labels = _keypoints(value, ids, scored)
    else:
        raise ValueError(f"Unsupported FiftyOne label type: {kind}")
    if task is Task.CLASSIFICATION:
        labels = labels[:1]
    return labels, notes


def labels_from_fo(value: Any, task: Task) -> list[Label]:
    """Internal labels of one FiftyOne label field value.

    Args:
        value: ``Classification`` (``Classifications``: the first), ``Detections``, ``Polylines``,
            ``Keypoints``, a ``{target: value}`` dict (regression) or None.
        task: task of the project (classification keeps one label).

    Returns:
        The labels, coordinates rounded to 6 decimals. Detections with a mask keep their box only.

    Raises:
        ValueError: unsupported label type.
    """
    return labels_and_notes(value, task)[0]


def fingerprint(value: Any, task: Task) -> str:
    """Fingerprint of the labels a FiftyOne value holds, to tell later whether someone changed it.

    The value is read the way a pull reads it, then hashed with
    :func:`activelabel.annotations.links.label_hash`, so differences FiftyOne does not keep (float noise below
    the hash's rounding, scores) do not count. The
    tags of the labels count too when there are any (a label tagged in the App is an edit), so a value
    without tags keeps the fingerprint it always had.

    Args:
        value: the FiftyOne label field value, a ``{target: value}`` dict (regression), or None.
        task: task of the project.

    Returns:
        The SHA-256 digest, as 64 hex characters.
    """
    labels = labels_from_fo(value, task)
    base = label_hash(labels)
    tags = sorted(sorted(lb.tags) for lb in labels if lb.tags)
    if not tags:
        return base
    body = json.dumps([base, tags], ensure_ascii=False)
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def labels_fingerprint(truth: Any, predicted: Any, task: Task) -> str:
    """Fingerprint of the labels a sample shows: its ground truth and its pre-annotations (#701).

    A sample without pre-annotations keeps the :func:`fingerprint` of its ground truth alone (the one written
    before pre-annotations had their own field), so the samples of an older dataset do not count as edited.

    Args:
        truth: the ground truth value (see :func:`fingerprint`).
        predicted: the value of the pre-annotation field, or None.
        task: task of the project.

    Returns:
        The SHA-256 digest, as 64 hex characters.
    """
    base = fingerprint(truth, task)
    if predicted is None or not labels_from_fo(predicted, task):
        return base
    body = json.dumps([base, fingerprint(predicted, task)])
    return hashlib.sha256(body.encode("utf-8")).hexdigest()
