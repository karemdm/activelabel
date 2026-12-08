"""Links between a project and one remote project in CVAT (``<project>/links.json``).

Format (docs/SYNC.md)::

    {"<tool>": {"url", "remote_id", "remote_name", "created", "last_sync", "revision", "tasks"?,
                "items": {"<image_id>": {"key": "<remote item key>", "base": "<label hash>",
                                         "labels": [<labels at the last synchronisation>],
                                         "removed"?: true, "edited"?: "<label hash>"}}}}

The ``base`` of an image is the :func:`label_hash` of its labels at the last synchronisation; ``labels``
are those labels themselves (what a three-way merge needs). An entry with ``base`` alone is the legacy
form. ``removed`` marks an image removed on both sides. ``edited`` is the hash of the labels an edit made
inside ActiveLabel saved (see :func:`mark_edited`): while the image still has them, they count as a local
change even when they are within the comparison's tolerance of ``labels``. ``revision`` goes up with every
new link, so a comparison made before it is recognised as old. ``tasks`` (optional) maps local tasks to
remote ones.
"""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json, write_json
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label, same_value
from activelabel.sync.remote import RemoteItem

LINKS_FILE = "links.json"
DECIMALS = 4
_lock = threading.RLock()


# -- hash -----------------------------------------------------------------------
def _round(value: Any) -> Any:
    """Round a number, or every number of a nested list, to ``DECIMALS`` decimals.

    Args:
        value: A number, or a list/tuple of numbers or of further lists.

    Returns:
        The rounded float, or a list with the same nesting.
    """
    if isinstance(value, (list, tuple)):
        return [_round(v) for v in value]
    return round(float(value), DECIMALS)


def _canonical(label: Label) -> str:
    """Canonical JSON text of one label, as used by :func:`label_hash`.

    Args:
        label: The label to write.

    Returns:
        Compact, key-sorted JSON of the class, geometry (rounded), track id, value (regression) and attribute
        values (#702; only when the label has some, so the hash of a label without them never changed).
    """
    data: dict[str, Any] = {"label": label.label}
    if label.bbox:
        data["bbox"] = _round(label.bbox)
    if label.polygons:
        data["polygons"] = _round(label.polygons)
    if label.keypoints:
        data["keypoints"] = _round(label.keypoints)
    if label.track is not None:
        data["track"] = label.track
    if label.value is not None:  # a regression value, exact (its scale depends on the target)
        data["value"] = float(label.value)
    if label.attributes:
        data["attributes"] = label.attributes
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def label_hash(labels: list[Label]) -> str:
    """Stable SHA-256 (hex) of the labels of one image in the internal format.

    Every label is written as canonical JSON (class, bbox, polygons, keypoints, track id, regression value
    and attribute values when there are some; the score is left out) with coordinates rounded to 4
    decimals, and the list
    is sorted, so the order of the labels and geometry noise below 0.00005 of the image size do not change
    the hash. No labels give the hash of the empty list.

    Args:
        labels: The labels of one image, in any order.

    Returns:
        The SHA-256 digest, as 64 hex characters.
    """
    body = "\n".join(sorted(_canonical(lb) for lb in labels))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


TOLERANCE = 0.002  # 0.2 % of the image side: about one pixel, the noise of a round trip through a tool


def _close(a: Any, b: Any, tol: float) -> bool:
    """Whether two geometry values (numbers or nested lists) match within ``tol``.

    Args:
        a: A number, a list (of numbers or lists) or any other value.
        b: The value to compare with ``a``.
        tol: Largest absolute difference accepted between two numbers.

    Returns:
        True when equal in structure and every pair of numbers is within ``tol``.
    """
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(float(a) - float(b)) <= tol
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_close(x, y, tol) for x, y in zip(a, b, strict=True))
    return a == b


def _label_close(a: Label, b: Label, tol: float) -> bool:
    """Whether two labels have the same class, track id, value, attribute values and geometry within ``tol``.

    The box of a label with polygons is derived from them (a COCO box is a pixel wider than the box the tool
    computes), so only the polygons are compared then.

    Args:
        a: First label.
        b: Second label.
        tol: Largest absolute difference accepted between two coordinates.

    Returns:
        True when the labels match.
    """
    if a.label != b.label or a.track != b.track or not same_value(a.value, b.value):
        return False
    if (a.attributes or {}) != (b.attributes or {}):
        return False
    fields = ("polygons", "keypoints") if a.polygons and b.polygons else ("bbox", "polygons", "keypoints")
    return all(_close(getattr(a, f), getattr(b, f), tol) for f in fields)


def same_labels(a: list[Label], b: list[Label], tol: float = TOLERANCE) -> bool:
    """True when both lists have the same labels, geometry within ``tol`` (relative), in any order.

    Args:
        a: First list of labels.
        b: Second list of labels.
        tol: Largest relative difference accepted between two coordinates.

    Returns:
        True when every label of one list pairs with a different label of the other.
    """
    if len(a) != len(b):
        return False
    left = list(b)
    for label in a:
        match = next((i for i, other in enumerate(left) if _label_close(label, other, tol)), None)
        if match is None:
            return False
        left.pop(match)
    return True


def _enclosing(rings: list[Any]) -> list[float]:
    """The relative box ``[x, y, width, height]`` around some polygon rings.

    Args:
        rings: Rings of ``[x, y]`` points (relative).

    Returns:
        The box that encloses every point.
    """
    xs = [p[0] for ring in rings for p in ring]
    ys = [p[1] for ring in rings for p in ring]
    return [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)]


MOVED_IOU = 0.5  # a loose part whose box overlaps a ring's box more than this is that ring, moved (#649)


def _box_iou(a: list[float], b: list[float]) -> float:
    """Intersection over union of two relative boxes ``[x, y, width, height]``.

    Args:
        a: A box.
        b: Another box.

    Returns:
        The IoU, 0 when they do not overlap or both are empty.
    """
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    inter = max(w, 0.0) * max(h, 0.0)
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def _find_parts(ref: Label, rings: list[Any], labels: list[Label], free: set[int], tol: float) -> list[int]:
    """The loose labels that are the rings of ``ref``, in the order of its rings (see :func:`rejoin_parts`).

    Args:
        ref: An object of the reference with two rings or more.
        rings: The one ring of each label of ``labels`` that can be a part (None for the others).
        labels: Labels read from the tool.
        free: Positions in ``labels`` not taken by another object yet.
        tol: Largest relative difference accepted between two coordinates.

    Returns:
        The position of the part of each ring, or an empty list when the object is not recognised.
    """
    wanted = ref.polygons or []
    same = [i for i in sorted(free) if labels[i].label == ref.label]
    found: list[int | None] = []
    for ring in wanted:
        found.append(next((i for i in same if i not in found and _close(rings[i], ring, tol)), None))
    if found.count(None) == len(found):
        return []
    for n, ring in enumerate(wanted):
        if found[n] is None:
            box = _enclosing([ring])
            scores = {i: _box_iou(box, _enclosing([rings[i]])) for i in same if i not in found}
            best = max(scores, key=scores.__getitem__, default=None)
            found[n] = best if best is not None and scores[best] > MOVED_IOU else None
    return [i for i in found if i is not None] if None not in found else []


def rejoin_parts(reference: list[Label], labels: list[Label], tol: float = TOLERANCE) -> list[Label]:
    """``labels`` with the loose parts of an object of ``reference`` joined into that object.

    A project sent to CVAT before objects of several parts were grouped has those parts there as separate
    objects (single-ring polygons, no track). The rings of an object of ``reference`` (two rings or more)
    are looked for among them, same class: a ring is found when one is the same within ``tol``, or, for a
    part moved or edited in the tool before it was grouped, when the box of one overlaps the ring's box by
    more than :data:`MOVED_IOU`. When every ring is found and at least one is unchanged, they are the same
    object: it is returned as one object (with the geometry the tool has), so the two sides are compared
    as objects and not as loose parts (#649). Each label is used once.

    Args:
        reference: Labels that already have the object as one (the project's).
        labels: Labels read from the tool.
        tol: Largest relative difference accepted between two coordinates.

    Returns:
        The labels in order, a joined object standing where its first found part was.
    """
    rings = [
        lb.polygons[0] if lb.polygons and len(lb.polygons) == 1 and lb.track is None else None
        for lb in labels
    ]
    free = {i for i, ring in enumerate(rings) if ring is not None}
    joined: dict[int, Label] = {}
    absorbed: set[int] = set()
    for ref in reference:
        found = _find_parts(ref, rings, labels, free, tol) if len(ref.polygons or []) > 1 else []
        if found:
            parts = [part for i in found if (part := rings[i]) is not None]
            joined[found[0]] = Label(
                **{**labels[found[0]].__dict__, "polygons": parts, "bbox": _enclosing(parts)}
            )
            absorbed.update(found[1:])
            free.difference_update(found)
    return [joined.get(i, lb) for i, lb in enumerate(labels) if i not in absorbed]


def _geometry_close(a: Label, b: Label, tol: float) -> bool:
    """Whether two labels have the same class, value and geometry within ``tol`` (track id ignored).

    Args:
        a: First label.
        b: Second label.
        tol: Largest absolute difference accepted between two coordinates.

    Returns:
        True when the labels match.
    """
    return (
        a.label == b.label
        and same_value(a.value, b.value)
        and all(_close(getattr(a, f), getattr(b, f), tol) for f in ("bbox", "polygons", "keypoints"))
    )


def carry_predictions(old: list[Label], new: list[Label], tol: float = TOLERANCE) -> list[Label]:
    """``new`` with the ``score`` and ``model`` of the pre-annotations of ``old`` they still match.

    A label of ``new`` with the same class and geometry (within ``tol``, track id ignored) as a model
    pre-annotation of ``old`` (one with a score or a model) is that same untouched label that went
    through a tool that does not keep scores, so it keeps them. A label that matches nothing was made
    or edited by a person: it stays without score (reviewed). Every old label is used at most once.

    Args:
        old: Labels before the round trip through the tool (pre-annotations carry score and model).
        new: Labels after the round trip.
        tol: Largest relative difference accepted between two coordinates.

    Returns:
        The labels of ``new``, with score and model restored where they match a pre-annotation.
    """
    free = [lb for lb in old if lb.score is not None or lb.model is not None]
    out: list[Label] = []
    for label in new:
        match = next((i for i, o in enumerate(free) if _geometry_close(o, label, tol)), None)
        if match is None or label.score is not None:
            out.append(label)
            continue
        source = free.pop(match)
        out.append(Label(**{**label.__dict__, "score": source.score, "model": source.model}))
    return out


def carry_pose_boxes(old: list[Label], new: list[Label], tol: float = TOLERANCE) -> list[Label]:
    """``new`` with the box of the pose objects of ``old`` whose points they still have.

    A tool without a box for a pose (CVAT points) gives back the box of the points, while the project
    may hold another one (from COCO, for example). A pose of ``new`` with the same class, track and
    keypoints (within ``tol``, visibility included) as a pose of ``old`` is that same object: it takes
    the old box, so the box alone never counts as a change made in the tool. A pose whose points moved
    keeps the box of its points. Every old label is used at most once.

    Args:
        old: Labels this side already has (the project's labels, then those of the last sync).
        new: Labels read from the tool.
        tol: Largest relative difference accepted between two coordinates.

    Returns:
        The labels of ``new``, with the old box where the points match.
    """
    free = [lb for lb in old if lb.keypoints]
    out: list[Label] = []
    for label in new:
        match = None
        if label.keypoints:
            match = next(
                (
                    i
                    for i, o in enumerate(free)
                    if o.label == label.label
                    and o.track == label.track
                    and _close(o.keypoints, label.keypoints, tol)
                ),
                None,
            )
        if match is None:
            out.append(label)
            continue
        out.append(Label(**{**label.__dict__, "bbox": list(free.pop(match).bbox or label.bbox or [])}))
    return out


def base_entry(key: str, labels: list[Label], removed: bool = False) -> dict[str, Any]:
    """Link entry of one image: its remote key, its labels at this synchronisation (and their hash).

    ``removed``: the image was removed on both sides at this synchronisation (excluded or deleted here,
    deleted frame there), so a later restore on one side is seen as a change.

    Args:
        key: Key of the item in the remote project.
        labels: The labels of the image at this synchronisation.
        removed: Whether the image was removed on both sides.

    Returns:
        The entry to store under the image id in the ``items`` of the link.
    """
    entry: dict[str, Any] = {
        "key": key,
        "base": label_hash(labels),
        "labels": [lb.as_dict() for lb in labels],
    }
    if removed:
        entry["removed"] = True
    return entry


def base_labels(entry: dict[str, Any]) -> list[Label] | None:
    """Labels of an image at the last synchronisation, or None when unknown.

    Args:
        entry: The link entry of the image (see :func:`base_entry`).

    Returns:
        The stored labels, or None for a legacy entry that only has ``base``.
    """
    if "labels" not in entry:
        return None
    return [Label.from_dict(x) for x in entry["labels"]]


# -- store ----------------------------------------------------------------------
def _file(project_dir: Path) -> Path:
    """Path of the links file of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``<project_dir>/links.json``.
    """
    return project_dir / LINKS_FILE


def load_links(project_dir: Path) -> dict[str, dict[str, Any]]:
    """Every link of a project by tool.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{tool: link}``; empty when the file is missing or malformed. An entry that is not a link (a value
        that is not an object, as a newer version might add) is left out.
    """
    data = read_json(_file(project_dir), {})
    return {k: v for k, v in data.items() if isinstance(v, dict)} if isinstance(data, dict) else {}


def get_link(project_dir: Path, tool: str) -> dict[str, Any] | None:
    """The link of a project with one tool, or None.

    Args:
        project_dir: Folder of the project.
        tool: Name of the tool (``cvat``).

    Returns:
        The link record, or None when the project is not linked with that tool.
    """
    link = load_links(project_dir).get(tool)
    return link if isinstance(link, dict) else None


def save_link(project_dir: Path, tool: str, link: dict[str, Any]) -> None:
    """Create or replace the link with one tool (its ``revision`` goes up by one: plans notice it).

    Args:
        project_dir: Folder of the project.
        tool: Name of the tool (``cvat``).
        link: The link record; its ``revision`` key is set in place.
    """
    with _lock:
        data = load_links(project_dir)
        before = data.get(tool)
        link["revision"] = (int(before.get("revision", 0)) if isinstance(before, dict) else 0) + 1
        data[tool] = link
        write_json(_file(project_dir), data)


def remove_link(project_dir: Path, tool: str) -> bool:
    """Forget the link with one tool (the remote project is untouched). Returns whether there was one.

    Args:
        project_dir: Folder of the project.
        tool: Name of the tool (``cvat``).

    Returns:
        True when a link existed and was removed, False when there was none.
    """
    with _lock:
        data = load_links(project_dir)
        if tool not in data:
            return False
        del data[tool]
        write_json(_file(project_dir), data)
        return True


def mark_edited(project_dir: Path, image_id: str, labels: list[Label]) -> list[str]:
    """Record that the labels of an image were edited in ActiveLabel, in every link that holds the image.

    The next comparison then takes the image as changed here (it is sent to the tool) and not as unchanged
    or as a conflict, even when the edit moved a shape by less than :data:`TOLERANCE`. The ``revision`` of
    the link does not change: a comparison made before stays valid for the other images, and its own check of
    the local labels refuses this one.

    Args:
        project_dir: Folder of the project.
        image_id: The image edited.
        labels: Its labels after the edit.

    Returns:
        The tools whose link was marked (none when no link holds the image).
    """
    marked: list[str] = []
    with _lock:
        data = load_links(project_dir)
        for tool, link in data.items():
            entry = (link.get("items") or {}).get(image_id)
            if isinstance(entry, dict) and entry.get("key"):
                entry["edited"] = label_hash(labels)
                marked.append(tool)
        if marked:
            write_json(_file(project_dir), data)
    return marked


def edited_here(entry: dict[str, Any] | None, labels: list[Label]) -> bool:
    """Whether an image still has the labels an edit in ActiveLabel saved, and they differ from the base.

    Args:
        entry: The link entry of the image, or None.
        labels: The labels of the image in the project now.

    Returns:
        True when :func:`mark_edited` recorded these labels and they are not the labels of the last
        synchronisation.
    """
    if not entry or not entry.get("edited"):
        return False
    now_hash = label_hash(labels)
    return bool(entry["edited"] == now_hash and entry.get("base") != now_hash)


def new_link(
    url: str, remote_id: str, remote_name: str, items: dict[str, dict[str, str]] | None = None
) -> dict[str, Any]:
    """A link record, created and synchronised now.

    Args:
        url: Web address of the remote project.
        remote_id: Id of the remote project (stored as text).
        remote_name: Name of the remote project.
        items: Initial ``{image_id: entry}`` of the link; None for none.

    Returns:
        The new link record, without ``revision`` (:func:`save_link` sets it).
    """
    stamp = now()
    return {
        "url": url,
        "remote_id": str(remote_id),
        "remote_name": remote_name,
        "created": stamp,
        "last_sync": stamp,
        "items": dict(items or {}),
    }


def public_view(tool: str, link: dict[str, Any]) -> dict[str, Any]:
    """What the API shows for a link.

    Args:
        tool: Name of the tool (``cvat``).
        link: The stored link record.

    Returns:
        The tool, address, remote id and name, last synchronisation and number of linked images.
    """
    return {
        "tool": tool,
        "url": link.get("url", ""),
        "remote_id": link.get("remote_id", ""),
        "remote_name": link.get("remote_name", ""),
        "last_sync": link.get("last_sync", ""),
        "images": len(link.get("items", {})),
    }


# -- matching -------------------------------------------------------------------
def match_by_name(records: list[ImageRecord], items: list[RemoteItem]) -> dict[str, RemoteItem]:
    """Pair remote items with project images by file name: ``{image_id: item}``.

    The full name is tried first (sub-folders included), then the base name ignoring case. A name is
    paired only when it is unique on both sides (two images or two items with the same name are
    ambiguous and stay unpaired, never silently collapsed). Every image and every item is used at
    most once.

    Args:
        records: The images of the project.
        items: The images of the remote project.

    Returns:
        The remote item of every paired image, by image id.
    """
    by_name: dict[str, list[ImageRecord]] = {}
    by_base: dict[str, list[ImageRecord]] = {}
    for r in records:
        by_name.setdefault(r.name, []).append(r)
        by_base.setdefault(Path(r.name.replace("\\", "/")).name.lower(), []).append(r)
    item_names: dict[str, int] = {}
    for item in items:
        item_names[item.file_name] = item_names.get(item.file_name, 0) + 1
    pairs: dict[str, RemoteItem] = {}
    rest: list[RemoteItem] = []
    for item in items:
        same = by_name.get(item.file_name, [])
        if len(same) == 1 and item_names[item.file_name] == 1 and same[0].id not in pairs:
            pairs[same[0].id] = item
        else:
            rest.append(item)
    # images sent from ActiveLabel keep the stored file name "<image id>.<ext>" in the remote tool
    by_id = {r.id: r for r in records}
    bases: dict[str, int] = {}
    for item in rest:
        base = Path(item.file_name.replace("\\", "/")).name.lower()
        bases[base] = bases.get(base, 0) + 1
    for item in rest:
        base = Path(item.file_name.replace("\\", "/")).name.lower()
        record = by_id.get(Path(base).stem)
        if record is not None and record.id not in pairs:
            pairs[record.id] = item
            continue
        candidates = [r for r in by_base.get(base, []) if r.id not in pairs]
        if len(candidates) == 1 and bases[base] == 1:
            pairs[candidates[0].id] = item
    return pairs
