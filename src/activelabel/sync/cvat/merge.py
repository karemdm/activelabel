"""Merging frames edited on both sides: shape matching, edit detection and the patches sent to CVAT."""

from __future__ import annotations

from collections import Counter
from typing import Any

from activelabel.annotations import links
from activelabel.exporting.masks import cvat_mask_fits
from activelabel.labels.attributes import AttributeSpec, for_class
from activelabel.labels.keypoints import cvat_skeleton_svg
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat.attributes import AttributeMap, attribute_spec, visibility_of
from activelabel.sync.cvat.shapes import (
    ELEMENT_FIELDS,
    class_aliases,
    labels_to_cvat,
    same_class,
    seen_points,
    shape_to_label,
    skeleton_elements,
)
from activelabel.sync.cvat.tracks import TRACKABLE

#: Shape types read into the project: those of tracks and masks (a polygon with holes, #1663).
CONVERTED = (*TRACKABLE, "mask")

SAME_SHAPE = links.TOLERANCE  # relative to the image side: shapes closer than this are the same shape
MATCH_IOU = 0.5  # an edited shape is the old one of the same class and type that overlaps it more than this
ACTIONS = ("delete", "update", "create")  # order of the PATCH requests of a write
KINDS = ("tags", "shapes", "tracks")


def _same_shape(
    old: dict[str, Any],
    new: dict[str, Any],
    w: int,
    h: int,
    spec: int | None = None,
    aliases: dict[int, int] | None = None,
    attrs: AttributeMap | None = None,
) -> bool:
    """Whether a shape CVAT has and a shape built from a label are the same (type, class, geometry).

    Args:
        old: A shape CVAT has (points in pixels).
        new: A shape built from a label (points in pixels).
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        spec: Id of the :data:`VISIBILITY` attribute of the label, or None.
        aliases: The class of each label id (:func:`class_aliases`); None compares the label ids.
        attrs: The project attributes on the CVAT labels, or None when the project has none.

    Returns:
        True when type and class match and every coordinate differs by at most ``SAME_SHAPE`` of the side
        (a turned rectangle is compared by its enclosing box, which is what the project has of it); masks
        must have the same pixels; points must also have the same visibility (:func:`visibility_of`),
        skeletons the same parts, and with ``attrs`` the values of the project attributes must be the same
        (:meth:`AttributeMap.differs`).
    """
    if old.get("type") != new.get("type") or not same_class(
        old.get("label_id"), new.get("label_id"), aliases
    ):
        return False
    if attrs is not None and attrs.differs(
        old.get("label_id"), old.get("attributes") or [], new.get("label_id"), new.get("attributes") or []
    ):
        return False
    sides = (max(w, 1), max(h, 1))
    if old.get("type") == "skeleton":
        ea, eb = skeleton_elements(old), skeleton_elements(new)
        return set(ea) == set(eb) and all(
            ea[k][2] == eb[k][2]
            and (
                ea[k][2] == 0
                or max(abs(ea[k][0] - eb[k][0]) / sides[0], abs(ea[k][1] - eb[k][1]) / sides[1]) <= SAME_SHAPE
            )
            for k in ea
        )
    if old.get("type") == "mask":
        mine = [round(float(v)) for v in new.get("points") or []]
        return [round(float(v)) for v in old.get("points") or []] == mine
    a, b = seen_points(old), [float(v) for v in new.get("points") or []]
    if len(a) != len(b):
        return False
    if not all(abs(p - q) / sides[i % 2] <= SAME_SHAPE for i, (p, q) in enumerate(zip(a, b, strict=True))):
        return False
    count = len(a) // 2
    return old.get("type") != "points" or visibility_of(old, count, spec) == visibility_of(new, count, spec)


def _extent(points: list[float]) -> tuple[float, float, float, float]:
    """The box ``(x0, y0, x1, y1)`` around flat pixel points, one pixel larger on every side.

    The margin gives a single point or a flat line an area, so it can still overlap its edited self.

    Args:
        points: Flat ``[x0, y0, x1, y1, ...]`` in pixels (at least one point).

    Returns:
        The left, top, right and bottom of the box, in pixels.
    """
    xs, ys = points[0::2], points[1::2]
    return min(xs) - 1, min(ys) - 1, max(xs) + 1, max(ys) + 1


def _overlap(old: dict[str, Any], new: dict[str, Any], aliases: dict[int, int] | None = None) -> float:
    """Intersection over union of the boxes around two shapes of the same type and class (0 otherwise).

    A turned rectangle counts with its enclosing box.

    Args:
        old: A shape CVAT has (points in pixels).
        new: A shape built from a label (points in pixels).
        aliases: The class of each label id (:func:`class_aliases`); None compares the label ids.

    Returns:
        The IoU, from 0 to 1.
    """
    if old.get("type") != new.get("type") or not same_class(
        old.get("label_id"), new.get("label_id"), aliases
    ):
        return 0.0
    a, b = seen_points(old), seen_points(new)
    if len(a) < 2 or len(b) < 2:
        return 0.0
    ax0, ay0, ax1, ay1 = _extent(a)
    bx0, by0, bx1, by1 = _extent(b)
    iw, ih = min(ax1, bx1) - max(ax0, bx0), min(ay1, by1) - max(ay0, by0)
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    return inter / ((ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter)


def _edited(
    old: dict[str, Any],
    new: dict[str, Any],
    w: int,
    h: int,
    spec: int | None = None,
    attrs: AttributeMap | None = None,
) -> dict[str, Any]:
    """The old shape with the geometry (and project attribute values) of the new one; the rest is kept.

    The geometry is taken as :func:`_moved` says. With ``attrs`` the values of the project attributes are
    the new shape's too, the other attributes of the old shape stay (:meth:`AttributeMap.merged`).

    Args:
        old: A shape CVAT has.
        new: The shape built from the edited label.
        w: Width of the frame in pixels.
        h: Height of the frame in pixels.
        spec: Id of the :data:`VISIBILITY` attribute of the label, or None.
        attrs: The project attributes on the CVAT labels, or None when the project has none.

    Returns:
        A copy of ``old`` with the geometry of ``new``.
    """
    moved = _moved(old, new, w, h, spec)
    if attrs is None:
        return moved
    kept = attrs.merged(
        old.get("label_id"), moved.get("attributes") or [], new.get("label_id"), new.get("attributes") or []
    )
    return {**moved, "attributes": kept}


def _moved(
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


def _visible(task: Task, label: Label) -> bool:
    """Whether a label read from CVAT is one the project keeps (the same rule as annotate.diff).

    Args:
        task: The task type of the project.
        label: A label converted from a CVAT shape.

    Returns:
        True when it has the geometry the task type uses (box, polygons or keypoints).
    """
    if task is Task.DETECTION:
        return bool(label.bbox)
    if task is Task.SEGMENTATION:
        return bool(label.polygons)
    if task is Task.KEYPOINTS:
        return bool(label.keypoints)
    return False


def _group_parts(shapes: list[dict[str, Any]], members: dict[int, list[int]]) -> None:
    """Make the parts of every multi-part object share one CVAT ``group``, in place (#649).

    The group the parts already have in CVAT is kept (the one most of them have, so a group made in CVAT,
    with other shapes in it, stays whole); parts that have none, or another one (parts sent before
    objects of several parts were grouped, a part added here), join it. When no part has a group, the
    fresh one given by :func:`labels_to_cvat` stays. A shape that changes group is a copy: it is sent as
    an update.

    Args:
        shapes: The shapes of the frame after the write; changed in place.
        members: For each object with several parts, keyed by its fresh group (0: not grouped), the
            positions of its parts in ``shapes``.
    """
    for fresh, where in members.items():
        if not fresh:
            continue
        have = Counter(g for i in where if (g := int(shapes[i].get("group") or 0)) and g != fresh)
        target = have.most_common(1)[0][0] if have else fresh
        for i in where:
            if int(shapes[i].get("group") or 0) != target:
                shapes[i] = {**shapes[i], "group": target}


def merge_frame(
    old_shapes: list[dict[str, Any]],
    old_tags: list[dict[str, Any]],
    labels: list[Label],
    ids: dict[str, int],
    frame: int,
    size: tuple[int, int],
    task: Task,
    specs: dict[int, int] | None = None,
    skeletons: dict[int, list[int]] | None = None,
    attrs: AttributeMap | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Shapes and tags of one frame after writing ``labels``: what CVAT has, changed only where needed.

    See the module docstring for what is converted. Unchanged shapes and tags are the old objects (the
    same Python objects). A label is matched first with a shape of the same geometry, else with the
    old shape of the same class and type it overlaps most (IoU above :data:`MATCH_IOU`): that shape is
    returned as an edited copy that keeps its id and everything else CVAT has for it. Only shapes the
    project can see (``task``: boxes for detection, polygons for segmentation, points for keypoints)
    are matched or removed; the others stay in CVAT as they are.

    Args:
        old_shapes: The shapes CVAT has on the frame.
        old_tags: The tags CVAT has on the frame.
        labels: The new labels of the frame.
        ids: CVAT label id of each class name.
        frame: Index of the frame in the task.
        size: ``(width, height)`` of the frame in pixels.
        task: The task type of the project.
        specs: Id of the :data:`VISIBILITY` attribute of each CVAT label that has one.
        skeletons: The sublabels of each skeleton label (:func:`skeleton_parts`); skeletons of those labels
            are converted (keypoints projects).
        attrs: The project attributes on the CVAT labels, or None when the project has none. A shape or tag
            whose values for them differ from the label's is an update (it keeps its id).

    Returns:
        The shapes and the tags the frame has after the write.
    """
    classification = task is Task.CLASSIFICATION
    w, h = size
    parts = skeletons or {}
    used = [int(s.get("group") or 0) for s in old_shapes]
    new_shapes, new_tags = labels_to_cvat(
        labels, ids, frame, w, h, specs, parts, max(used, default=0) + 1, attrs
    )
    vis = specs or {}
    aliases = class_aliases(ids)
    known = set(ids.values())
    kept_shapes: list[dict[str, Any]] = []
    convertible: list[dict[str, Any]] = []
    for s in old_shapes:
        lid = int(s.get("label_id") or -1)  # -1: no label (never a CVAT id)
        kind_ok = s.get("type") in CONVERTED or (s.get("type") == "skeleton" and lid in parts)
        mine = not classification and kind_ok and lid in known
        converted = shape_to_label(s, "x", w, h, vis.get(lid), parts.get(lid)) if mine else None
        mine = converted is not None and _visible(task, converted)
        (convertible if mine else kept_shapes).append(s)
    unmatched: list[dict[str, Any]] = []
    members: dict[int, list[int]] = {}  # object (its fresh group) -> positions of its parts in kept_shapes
    for shape in new_shapes:
        spec = vis.get(shape["label_id"])
        match = next(
            (i for i, o in enumerate(convertible) if _same_shape(o, shape, w, h, spec, aliases, attrs)), None
        )
        if match is None:
            unmatched.append(shape)
        else:
            members.setdefault(int(shape.get("group") or 0), []).append(len(kept_shapes))
            kept_shapes.append(convertible.pop(match))
    for shape in unmatched:
        scores = [_overlap(o, shape, aliases) for o in convertible]
        best = max(range(len(scores)), key=scores.__getitem__, default=None)
        members.setdefault(int(shape.get("group") or 0), []).append(len(kept_shapes))
        if best is not None and scores[best] > MATCH_IOU:
            edited = _edited(convertible.pop(best), shape, w, h, vis.get(shape["label_id"]), attrs)
            kept_shapes.append(edited)
        else:
            kept_shapes.append(shape)
    _group_parts(kept_shapes, members)
    # what is left in ``convertible`` is gone from the labels: it is deleted
    old_known = [t for t in old_tags if classification and t.get("label_id") in known]
    kept_tags = [t for t in old_tags if not any(t is o for o in old_known)]
    for tag in new_tags:
        if classification:
            match = next(
                (
                    i
                    for i, o in enumerate(old_known)
                    if same_class(o.get("label_id"), tag["label_id"], aliases)
                ),
                None,
            )
            kept_tags.append(_updated_tag(old_known.pop(match), tag, attrs) if match is not None else tag)
        elif not any(same_class(o.get("label_id"), tag["label_id"], aliases) for o in kept_tags):
            kept_tags.append(tag)
    return kept_shapes, kept_tags


def _updated_tag(old: dict[str, Any], new: dict[str, Any], attrs: AttributeMap | None) -> dict[str, Any]:
    """The tag CVAT has, with the project attribute values of the tag built from the label.

    Args:
        old: A tag CVAT has.
        new: The tag built from the label.
        attrs: The project attributes on the CVAT labels, or None when the project has none.

    Returns:
        ``old`` itself when its values are the label's, else a copy with the label's (same id).
    """
    if attrs is None or not attrs.differs(
        old.get("label_id"), old.get("attributes") or [], new.get("label_id"), new.get("attributes") or []
    ):
        return old
    merged = attrs.merged(
        old.get("label_id"), old.get("attributes") or [], new.get("label_id"), new.get("attributes") or []
    )
    return {**old, "attributes": merged}


def empty_patch() -> dict[str, dict[str, list[dict[str, Any]]]]:
    """An empty set of changes: ``{action: {kind: []}}`` for every action and kind.

    Returns:
        The lists of objects to delete, update and create, per kind (tags, shapes, tracks).
    """
    return {action: {kind: [] for kind in KINDS} for action in ACTIONS}


def add_delta(
    patch: dict[str, dict[str, list[dict[str, Any]]]],
    kind: str,
    old: list[dict[str, Any]],
    new: list[dict[str, Any]],
) -> None:
    """Add to ``patch`` what turns ``old`` into ``new`` (objects of one kind on one frame).

    An object of ``new`` that is one of ``old`` (the same Python object) is unchanged; one with the id
    of an old object is an update; any other is created. Old objects that are neither kept nor updated
    are deleted: only objects that were read (``old``) can be deleted.

    Args:
        patch: The changes, see :func:`empty_patch`; changed in place.
        kind: ``tags``, ``shapes`` or ``tracks``.
        old: The objects CVAT has (as read).
        new: The objects after the write.
    """
    kept = {id(x) for x in new}
    old_ids = {o.get("id") for o in old if o.get("id") is not None}
    updated: set[Any] = set()
    for item in new:
        if any(item is o for o in old):
            continue
        if item.get("id") is not None and item["id"] in old_ids:
            patch["update"][kind].append(item)
            updated.add(item["id"])
        else:
            patch["create"][kind].append(item)
    for o in old:
        if id(o) not in kept and (o.get("id") is None or o["id"] not in updated):
            patch["delete"][kind].append(o)


def not_converted_reason(shape: dict[str, Any], task: Task, parts: dict[int, list[int]]) -> str | None:
    """Why a CVAT shape does not reach the project as it is, as a key of :attr:`RemoteItem.not_converted`.

    Args:
        shape: A CVAT shape of a known label.
        task: The task type of the project.
        parts: The sublabels of each skeleton label.

    Returns:
        The shape type when ActiveLabel does not convert it (``ellipse``, ``polyline``, ``cuboid``, a
        ``mask`` without pixels or that does not fill its box, or ``skeleton`` outside keypoints projects /
        without parts), ``rotated_rectangle`` for a turned rectangle read as its enclosing box, else None.
    """
    kind = str(shape.get("type"))
    if kind == "skeleton":
        return None if task is Task.KEYPOINTS and shape.get("label_id") in parts else kind
    if kind not in CONVERTED:
        return kind
    if kind == "mask":
        return None if cvat_mask_fits([float(v) for v in shape.get("points") or []]) else kind
    return "rotated_rectangle" if kind == "rectangle" and shape.get("rotation") else None


def sendable(item: dict[str, Any]) -> dict[str, Any]:
    """An annotation object as it is sent back: the parts of a skeleton keep only their own fields.

    Args:
        item: A tag, shape or track (as read, or built here).

    Returns:
        ``item`` itself, or for a skeleton shape a copy whose ``elements`` keep only
        :data:`ELEMENT_FIELDS` (tracks are returned as they are).
    """
    if not item.get("elements") or item.get("shapes"):
        return item
    return {
        **item,
        "elements": [{k: v for k, v in el.items() if k in ELEMENT_FIELDS} for el in item["elements"]],
    }


def audit_task(task: dict[str, Any], base_url: str) -> dict[str, Any]:
    """One CVAT task as the audit lists it: id, name, number of images and its address on the server.

    Args:
        task: A task as ``GET /api/tasks`` returns it.
        base_url: The address of the CVAT server, without a trailing slash.

    Returns:
        ``{id, name, size, url}``.
    """
    return {
        "id": str(task["id"]),
        "name": str(task.get("name", "")),
        "size": int(task.get("size") or 0),
        "url": f"{base_url}/tasks/{task['id']}",
    }


def split_key(key: str) -> tuple[int, int]:
    """Split an item key ``"<task_id>:<frame>"``.

    Args:
        key: The key of an image on the remote.

    Returns:
        The task id and the frame index.

    Raises:
        ToolError: The key is not of that form.
    """
    task, _, frame = str(key).partition(":")
    if not (task.isdigit() and frame.isdigit()):
        raise ToolError(f"'{key}' is not a CVAT item key (expected '<task>:<frame>').")
    return int(task), int(frame)


def label_payload(
    name: str, specs: list[AttributeSpec] | None = None, pose: dict[str, Any] | None = None
) -> dict[str, Any]:
    """A CVAT label with the attributes of the project that apply to its class.

    A class of a keypoints project whose points are named is a ``skeleton`` label (#4002): one ``points``
    sublabel per point name, in order, and the lines of the project skeleton in its drawing
    (:func:`cvat_skeleton_svg`); any other class is a label of type ``any``.

    Args:
        name: The class name.
        specs: The attributes of the project (None for none).
        pose: The keypoint schema of the project (``names``, ``skeleton``, see
            :meth:`Project.keypoint_schema`), or None for a project that is not of keypoints.

    Returns:
        The label as CVAT takes it when creating or patching a project.
    """
    mine = [attribute_spec(s) for s in for_class(specs or [], name)]
    names = list((pose or {}).get("names") or [])
    if not names:
        return {"name": name, "type": "any", "attributes": mine}
    return {
        "name": name,
        "type": "skeleton",
        "attributes": mine,
        "sublabels": [{"name": n, "type": "points", "attributes": []} for n in names],
        "svg": cvat_skeleton_svg(names, list((pose or {}).get("skeleton") or [])),
    }
