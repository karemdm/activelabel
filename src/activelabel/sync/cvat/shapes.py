"""Conversion between internal labels and CVAT shapes, skeletons and classes.

A polygon with holes (#1663) goes to CVAT as a ``mask`` shape, since a CVAT polygon has no hole, and a CVAT
mask comes back as the rings and holes of its pixels (:mod:`activelabel.exporting.masks`).
"""

from __future__ import annotations

from typing import Any

from activelabel.annotations import links
from activelabel.annotations.geometry import enclosing_box
from activelabel.exporting.masks import cvat_mask_points, cvat_mask_rings
from activelabel.labels.geometry import pose_box
from activelabel.labels.model import MISSING_CORNER, Label, clamp01
from activelabel.sync.cvat.attributes import AttributeMap, read_attributes, visibility_attrs, visibility_of

SAME_SHAPE = links.TOLERANCE  # relative to the image side: shapes closer than this are the same shape


# -- conversions ---------------------------------------------------------------------------------
def bounding_box(xs: list[float], ys: list[float]) -> list[float]:
    """The bounding box of a set of points.

    Args:
        xs: The x coordinates (relative 0..1).
        ys: The y coordinates (relative 0..1), same length as ``xs``.

    Returns:
        ``[x, y, width, height]``, relative 0..1.
    """
    x0, y0 = min(xs), min(ys)
    return [x0, y0, max(xs) - x0, max(ys) - y0]


def seen_points(shape: dict[str, Any]) -> list[float]:
    """The pixel points of a shape as the project sees them.

    A turned rectangle gives its enclosing box; a skeleton its labeled points.

    Args:
        shape: A CVAT shape.

    Returns:
        Flat ``[x0, y0, x1, y1, ...]`` in pixels.
    """
    if shape.get("type") == "skeleton":
        return [c for x, y, v in skeleton_elements(shape).values() if v > 0 for c in (x, y)]
    pts = [float(p) for p in shape.get("points") or []]
    if shape.get("type") == "mask":
        return _mask_corners(pts)
    if shape.get("type") == "rectangle" and len(pts) >= 4 and shape.get("rotation"):
        return enclosing_box(pts, float(shape["rotation"]))
    return pts


def _mask_corners(points: list[float]) -> list[float]:
    """The corners of the box of a CVAT mask (its last four points name the first and last pixel).

    Args:
        points: The points of a ``mask`` shape.

    Returns:
        ``[left, top, right + 1, bottom + 1]`` in pixels, or ``[]`` for a mask without its box.
    """
    if len(points) < 5:
        return []
    left, top, right, bottom = points[-4:]
    return [left, top, right + 1, bottom + 1]


def flat_labels(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The labels of a project with each sublabel of a skeleton as its own row, under a ``parent_id``.

    ``GET /api/labels?project_id=`` lists only the top-level labels and nests the parts of a skeleton in its
    ``sublabels``; some servers list the sublabels as rows of their own with a ``parent_id`` too. Both forms
    give the same rows here, each label once.

    Args:
        rows: Labels as ``GET /api/labels`` lists them.

    Returns:
        The rows, followed by the nested sublabels not listed yet (each with the ``parent_id`` of its
        skeleton).
    """
    out = list(rows)
    seen = {r.get("id") for r in rows if r.get("id") is not None}
    for row in rows:
        for sub in row.get("sublabels") or []:
            if isinstance(sub, dict) and sub.get("id") is not None and sub["id"] not in seen:
                seen.add(sub["id"])
                out.append({**sub, "parent_id": row.get("id")})
    return out


def skeleton_parts(rows: list[dict[str, Any]]) -> dict[int, list[int]]:
    """The sublabels of each skeleton label, in order (their ids, ascending: the order they were made in).

    Args:
        rows: Labels as ``GET /api/labels`` lists them (parts nested in ``sublabels`` or listed as rows
            with a ``parent_id``).

    Returns:
        ``{skeleton label id: [sublabel id, ...]}``.
    """
    rows = flat_labels(rows)
    skeletons = {int(r["id"]) for r in rows if r.get("type") == "skeleton" and not r.get("parent_id")}
    out: dict[int, list[int]] = {sid: [] for sid in skeletons}
    for r in sorted(rows, key=lambda r: int(r["id"])):
        if r.get("parent_id") in skeletons:
            out[int(r["parent_id"])].append(int(r["id"]))
    return out


def skeleton_elements(shape: dict[str, Any]) -> dict[int, tuple[float, float, float]]:
    """The points of a skeleton shape by sublabel: ``(x, y, visibility)`` in pixels.

    Args:
        shape: A CVAT skeleton shape (its ``elements`` are points shapes of one point each).

    Returns:
        ``{sublabel id: (x, y, v)}`` with v 0 (outside or no point), 1 (occluded) or 2.
    """
    out: dict[int, tuple[float, float, float]] = {}
    for el in shape.get("elements") or []:
        pts = [float(v) for v in el.get("points") or []]
        if el.get("label_id") is None:
            continue
        if el.get("outside") or len(pts) < 2:
            out[int(el["label_id"])] = (0.0, 0.0, 0.0)
        else:
            out[int(el["label_id"])] = (pts[0], pts[1], 1.0 if el.get("occluded") else 2.0)
    return out


ELEMENT_FIELDS = (  # what a part of a skeleton shape has (no rotation, no parts of its own)
    "id",
    "type",
    "frame",
    "label_id",
    "points",
    "occluded",
    "outside",
    "z_order",
    "source",
    "attributes",
)


def _skeleton_payload(
    frame: int, label_id: int, parts: list[int], points: list[list[float]]
) -> dict[str, Any]:
    """A new CVAT skeleton shape: one element per sublabel (a missing point is an ``outside`` element).

    Args:
        frame: Index of the frame in the task.
        label_id: The CVAT id of the skeleton label.
        parts: The sublabel ids, in order.
        points: ``[x, y, v]`` per point, in pixels (v 0: not labeled, 1: occluded, 2: visible).

    Returns:
        The shape as the annotations endpoint takes it.
    """
    elements = []
    for n, sub in enumerate(parts):
        x, y, v = (points[n] + [0.0, 0.0, 0.0])[:3] if n < len(points) else (0.0, 0.0, 0.0)
        part = {**_shape_payload("points", frame, sub, [x, y]), "occluded": v == 1, "outside": v <= 0}
        elements.append({k: part[k] for k in ELEMENT_FIELDS if k in part})
    return {**_shape_payload("skeleton", frame, label_id, []), "elements": elements}


def shape_to_label(
    shape: dict[str, Any],
    name: str,
    w: int,
    h: int,
    spec: int | None = None,
    parts: list[int] | None = None,
    names: dict[int, str] | None = None,
) -> Label | None:
    """One CVAT shape -> internal label (None for unsupported types).

    Args:
        shape: A CVAT shape (``type``, ``points`` in pixels, ``occluded``, ``attributes``).
        name: The class name to give the label.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        spec: Id of the :data:`VISIBILITY` attribute of the shape's label (points), or None.
        parts: The sublabel ids of the shape's label when it is a skeleton (:func:`skeleton_parts`).
        names: The name of each attribute spec (:func:`attribute_names`); the label gets the values of the
            shape's own attributes (not those of a skeleton's elements) in ``Label.attributes``.

    Returns:
        The label with relative 0..1 geometry, or None for a type that is not converted or too few points.
    """
    label = _shape_geometry(shape, name, w, h, spec, parts)
    if label is not None and names:
        label.attributes = read_attributes(shape.get("attributes"), names)
    return label


def _shape_geometry(
    shape: dict[str, Any], name: str, w: int, h: int, spec: int | None, parts: list[int] | None
) -> Label | None:
    """The label of a CVAT shape without its attributes (see :func:`shape_to_label`).

    Args:
        shape: A CVAT shape.
        name: The class name to give the label.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        spec: Id of the :data:`VISIBILITY` attribute of the shape's label (points), or None.
        parts: The sublabel ids of the shape's label when it is a skeleton.

    Returns:
        The label with relative 0..1 geometry, or None for a type that is not converted or too few points.
    """
    if shape.get("type") == "skeleton":
        return _skeleton_to_label(shape, name, w, h, parts or [])
    kind, pts = shape.get("type"), seen_points(shape)
    w, h = max(w, 1), max(h, 1)
    xs = [clamp01(x / w) for x in pts[0::2]]
    ys = [clamp01(y / h) for y in pts[1::2]]
    if kind == "rectangle" and len(pts) >= 4:
        x0, x1 = sorted(xs[:2])
        y0, y1 = sorted(ys[:2])
        return Label(name, bbox=[x0, y0, x1 - x0, y1 - y0])
    if kind == "polygon" and len(pts) >= 6:
        return Label(
            name, bbox=bounding_box(xs, ys), polygons=[[[x, y] for x, y in zip(xs, ys, strict=True)]]
        )
    if kind == "mask":
        return _mask_to_label(shape, name, w, h)
    if kind == "points" and len(pts) >= 2:
        vis = visibility_of(shape, len(xs), spec)
        kps = [
            [0.0, 0.0, 0.0] if (px, py) == MISSING_CORNER else [x, y, v]
            for px, py, x, y, v in zip(pts[0::2], pts[1::2], xs, ys, vis, strict=True)
        ]
        return Label(name, bbox=pose_box(kps) or [0.0, 0.0, 0.0, 0.0], keypoints=kps)
    return None


def _mask_to_label(shape: dict[str, Any], name: str, w: int, h: int) -> Label | None:
    """A CVAT mask -> one label with the rings and holes of its pixels (#1663).

    Args:
        shape: A CVAT ``mask`` shape.
        name: The class name to give the label.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.

    Returns:
        The label (``holes`` only when the mask has some), or None for a mask without pixels.
    """
    polygons, holes = cvat_mask_rings([float(p) for p in shape.get("points") or []], w, h)
    if not polygons:
        return None
    xs = [p[0] for ring in polygons for p in ring]
    ys = [p[1] for ring in polygons for p in ring]
    return Label(name, bbox=bounding_box(xs, ys), polygons=polygons, holes=holes or None)


def join_parts(shapes: list[dict[str, Any]], labels: list[Label | None]) -> list[Label]:
    """The labels of some CVAT shapes of one frame, polygons of one ``group`` and class joined in one object.

    Args:
        shapes: The CVAT shapes of the frame (``type``, ``label_id`` and ``group`` are used).
        labels: The label of each shape, same order (None for one that was not converted).

    Returns:
        The labels in order; the polygon parts of a shape group (``group`` above 0) of one class are the
        polygons of its first label, whose box encloses all of them.
    """
    out: list[Label] = []
    first: dict[tuple[Any, int], Label] = {}
    for shape, label in zip(shapes, labels, strict=True):
        if label is None:
            continue
        group = int(shape.get("group") or 0)
        head = first.get((shape.get("label_id"), group)) if shape.get("type") == "polygon" and group else None
        if head is None or not (head.bbox and label.bbox and head.polygons and label.polygons):
            out.append(label)
            if shape.get("type") == "polygon" and group:
                first.setdefault((shape.get("label_id"), group), label)
            continue
        head.polygons += label.polygons
        x0, y0 = min(head.bbox[0], label.bbox[0]), min(head.bbox[1], label.bbox[1])
        x1 = max(head.bbox[0] + head.bbox[2], label.bbox[0] + label.bbox[2])
        y1 = max(head.bbox[1] + head.bbox[3], label.bbox[1] + label.bbox[3])
        head.bbox = [x0, y0, x1 - x0, y1 - y0]
    return out


def _skeleton_to_label(shape: dict[str, Any], name: str, w: int, h: int, parts: list[int]) -> Label | None:
    """A CVAT skeleton -> one pose label, its points in the order of ``parts``.

    Args:
        shape: A CVAT skeleton shape.
        name: The class name to give the label.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        parts: The sublabel ids of the skeleton label, in order.

    Returns:
        The pose (the box of its labeled points with the annotator's margin, :func:`pose_box`), or None when
        the skeleton has no part.
    """
    found = skeleton_elements(shape)
    if not parts or not found:
        return None
    w, h = max(w, 1), max(h, 1)
    kps: list[list[float]] = []
    for sub in parts:
        x, y, v = found.get(sub, (0.0, 0.0, 0.0))
        kps.append([clamp01(x / w), clamp01(y / h), v] if v > 0 else [0.0, 0.0, 0.0])
    return Label(name, bbox=pose_box(kps) or [0.0, 0.0, 0.0, 0.0], keypoints=kps)


def _shape_payload(kind: str, frame: int, label_id: int, points: list[float]) -> dict[str, Any]:
    """A new CVAT shape with the default fields (no attributes, not occluded, manual source).

    Args:
        kind: The CVAT shape type (``rectangle``, ``polygon``, ``mask`` or ``points``).
        frame: Index of the frame in the task.
        label_id: The CVAT id of the label (class).
        points: Flat ``[x0, y0, x1, y1, ...]`` in pixels.

    Returns:
        The shape as the annotations endpoint takes it.
    """
    return {
        "type": kind,
        "frame": frame,
        "label_id": label_id,
        "points": points,
        "rotation": 0,
        "occluded": False,
        "outside": False,
        "z_order": 0,
        "group": 0,
        "source": "manual",
        "attributes": [],
    }


def moved_shape(
    old: dict[str, Any], new: dict[str, Any], w: int, h: int, spec: int | None = None
) -> dict[str, Any]:
    """The old shape with the geometry of the new one: id, attributes, occluded, z_order... are kept.

    A skeleton takes the points of the new one part by part (:func:`_edited_skeleton`). Points also take
    the visibility of the new shape (``occluded`` and the :data:`VISIBILITY` attribute;
    the other attributes are kept). A turned rectangle whose enclosing box was only moved (same size
    within :data:`SAME_SHAPE`) is moved and keeps its turn. When the box was resized there is no honest
    way to turn it back: the rectangle becomes the new axis-aligned box (``rotation`` 0), which is what
    the person drew.

    Args:
        old: A shape CVAT has.
        new: The shape built from the edited label.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        spec: Id of the :data:`VISIBILITY` attribute of the label, or None.

    Returns:
        A copy of ``old`` with the geometry of ``new``.
    """
    if old.get("type") == "skeleton":
        return _edited_skeleton(old, new)
    if old.get("type") == "points":
        others = [a for a in old.get("attributes") or [] if spec is None or a.get("spec_id") != spec]
        mine = [a for a in new.get("attributes") or [] if spec is not None and a.get("spec_id") == spec]
        return {
            **old,
            "points": new["points"],
            "occluded": bool(new.get("occluded")),
            "attributes": others + mine,
        }
    if old.get("type") != "rectangle" or not old.get("rotation"):
        return {**old, "points": new["points"]}
    seen, box = seen_points(old), [float(v) for v in new["points"]]
    same_w = abs((seen[2] - seen[0]) - (box[2] - box[0])) / max(w, 1) <= SAME_SHAPE
    same_h = abs((seen[3] - seen[1]) - (box[3] - box[1])) / max(h, 1) <= SAME_SHAPE
    if not (same_w and same_h):
        return {**old, "points": box, "rotation": 0}
    dx, dy = box[0] - seen[0], box[1] - seen[1]
    pts = [float(v) for v in old["points"]]
    return {**old, "points": [v + (dx if i % 2 == 0 else dy) for i, v in enumerate(pts)]}


def _edited_skeleton(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """The old skeleton with the points of the new one: each element keeps its id and attributes.

    Args:
        old: A skeleton CVAT has.
        new: The skeleton built from the edited label.

    Returns:
        A copy of ``old`` whose elements have the points, ``occluded`` and ``outside`` of ``new`` (and only
        the fields of a skeleton element, :data:`ELEMENT_FIELDS`).
    """
    fresh = {el.get("label_id"): el for el in new.get("elements") or []}
    elements = []
    for el in old.get("elements") or []:
        src = fresh.pop(el.get("label_id"), None)
        changed = {**el, **{k: src[k] for k in ("points", "occluded", "outside")}} if src is not None else el
        elements.append({k: v for k, v in changed.items() if k in ELEMENT_FIELDS})
    return {**old, "elements": elements + list(fresh.values())}


def class_id(ids: dict[str, int], name: str) -> int | None:
    """The CVAT label of a class: the one with exactly that name, else the first that differs only in case.

    Args:
        ids: CVAT label id of each label name of the project.
        name: The class name.

    Returns:
        The label id, or None when the project has no such label.
    """
    if name in ids:
        return ids[name]
    folded = name.casefold()
    return next((i for n, i in ids.items() if n.casefold() == folded), None)


def class_aliases(ids: dict[str, int]) -> dict[int, int]:
    """Every CVAT label id -> the id of the label of its class (labels differing only in case are one class).

    Args:
        ids: CVAT label id of each label name of the project.

    Returns:
        ``{label id: id of the first label with the same name ignoring case}``.
    """
    first: dict[str, int] = {}
    for name, lid in ids.items():
        first.setdefault(name.casefold(), lid)
    return {lid: first[name.casefold()] for name, lid in ids.items()}


def same_class(a: Any, b: Any, aliases: dict[int, int] | None) -> bool:
    """Whether two CVAT label ids are the same class (see :func:`class_aliases`).

    Args:
        a: A label id.
        b: Another label id.
        aliases: The class of each label id, or None to compare the ids themselves.

    Returns:
        True when both are the same class.
    """
    if aliases is None:
        return bool(a == b)
    return aliases.get(a, a) == aliases.get(b, b)


def labels_to_cvat(
    labels: list[Label],
    ids: dict[str, int],
    frame: int,
    w: int,
    h: int,
    specs: dict[int, int] | None = None,
    skeletons: dict[int, list[int]] | None = None,
    first_group: int = 1,
    attrs: AttributeMap | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Internal labels -> ``(shapes, tags)`` of one frame, in pixels (unknown classes are skipped).

    An object with several polygon parts is written as one polygon per part that share a CVAT ``group``
    (numbered from ``first_group``), so that :func:`join_parts` gives it back as one object. An object with
    holes is written as one ``mask`` shape (:func:`activelabel.exporting.masks.cvat_mask_points`).

    Args:
        labels: The labels of the frame (relative 0..1 geometry).
        ids: CVAT label id of each class name.
        frame: Index of the frame in the task.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        specs: Id of the :data:`VISIBILITY` attribute of each CVAT label that has one (poses that mix
            visibilities 1 and 2 need it, see :func:`visibility_attrs`).
        skeletons: The sublabels of each skeleton label (:func:`skeleton_parts`): a pose of such a class
            is written as a skeleton.
        first_group: The ``group`` of the first multi-part object of the frame (the next ones follow);
            it must not be used by another shape of the frame.
        attrs: The attributes of the project on the CVAT labels, or None when the project has none: every
            shape and tag then carries a value for each attribute of its class (:meth:`AttributeMap.payload`).

    Returns:
        The CVAT shapes and the CVAT tags (labels without geometry) of the frame.
    """
    group = first_group
    shapes: list[dict[str, Any]] = []
    tags: list[dict[str, Any]] = []

    for lb in labels:
        lid = class_id(ids, lb.label)
        if lid is None:
            continue
        mine = attrs.payload(lid, lb) if attrs is not None else []
        mask = cvat_mask_points(lb, w, h) if lb.polygons and lb.holes else None
        if mask is not None:
            shapes.append({**_shape_payload("mask", frame, lid, mask), "attributes": list(mine)})
        elif lb.polygons:
            rings = [ring for ring in lb.polygons if len(ring) >= 3]
            for ring in rings:
                points = [v for p in ring for v in (p[0] * w, p[1] * h)]
                shape = {**_shape_payload("polygon", frame, lid, points), "attributes": list(mine)}
                shapes.append({**shape, "group": group} if len(rings) > 1 else shape)
            group += len(rings) > 1
        elif lb.keypoints and lid in (skeletons or {}):
            pixels = [[kp[0] * w, kp[1] * h, kp[2] if len(kp) > 2 else 2.0] for kp in lb.keypoints]
            skeleton = _skeleton_payload(frame, lid, (skeletons or {})[lid], pixels)
            shapes.append({**skeleton, "attributes": mine})
        elif lb.keypoints:
            flat: list[float] = []
            for kp in lb.keypoints:
                missing = len(kp) > 2 and kp[2] <= 0
                flat += list(MISSING_CORNER) if missing else [kp[0] * w, kp[1] * h]
            occluded, attributes = visibility_attrs(lb, (specs or {}).get(lid))
            shapes.append(
                {
                    **_shape_payload("points", frame, lid, flat),
                    "occluded": occluded,
                    "attributes": attributes + mine,
                }
            )
        elif lb.bbox:
            x, y, bw, bh = lb.bbox
            rect = _shape_payload("rectangle", frame, lid, [x * w, y * h, (x + bw) * w, (y + bh) * h])
            shapes.append({**rect, "attributes": mine})
        else:
            tags.append({"frame": frame, "label_id": lid, "group": 0, "source": "manual", "attributes": mine})
    return shapes, tags
