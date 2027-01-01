"""COCO JSON: boxes, polygons, RLE masks and keypoints (with their names and skeleton).

An uncompressed RLE mask (``counts`` a list, as ActiveLabel writes an object with holes and CVAT writes a
mask) is read as rings and holes along the pixel edges (#2385), so it fills the same pixels. A compressed one
(``counts`` a string) is not decoded: the object is counted (problem ``rle_bbox_only``) and imported with
its ``bbox`` only.

An ``iscrowd`` annotation marks a region of many objects, which COCO's own evaluation ignores: it is not
imported as an object (it would teach a box or mask around a whole crowd) and the report counts it
(``crowd_skipped``, #4312), as the Continuous Learning import refuses a crowd region (``shape_crowd``).

The ``attributes`` object of an annotation (as CVAT's COCO export and ActiveLabel's write it) gives the
values of the label's attributes (#702); the ones CVAT adds of its own (``occluded``, ``rotation``,
``track_id``, ``keyframe``) are left out. COCO does not define attributes, so their types come from the values
(see :func:`activelabel.labels.attributes.infer_specs`).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy

from activelabel.annotations.context import ParseContext, bbox_of_points, declared_size
from activelabel.labels.keypoints import from_coco_skeleton
from activelabel.labels.model import Label
from activelabel.labels.outlines import mask_rings

CVAT_EXTRAS = frozenset({"occluded", "rotation", "track_id", "keyframe", "z_order"})  # not label attributes


def parse_coco(ctx: ParseContext, files: list[Path]) -> None:
    """Read COCO files into ``ctx``.

    Args:
        ctx: parse context; receives the classes, the labels, the names of the files read (``ctx.files``) and
            the problems.
        files: staged files; only ``.json`` files are read, and one that is not a COCO file is reported as
            ``invalid_file``.
    """
    for path in files:
        if path.suffix.lower() != ".json":
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if not isinstance(data, dict) or not isinstance(data.get("images"), list):
                raise ValueError("not a COCO file")
            _parse_one(ctx, data)
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
            ctx.problem("invalid_file", f"{path.name}: {exc}")
            continue
        ctx.files.append(path.name)


def _in_id_order(categories: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The categories by ascending ``id``: the class order a model trained on the file uses.

    Args:
        categories: the ``categories`` of a COCO file.

    Returns:
        The categories sorted by id; as listed when the ids cannot be compared.
    """
    try:
        return sorted(categories, key=lambda cat: cat["id"])
    except TypeError:
        return list(categories)


def _parse_one(ctx: ParseContext, data: dict[str, Any]) -> None:
    """Read one decoded COCO document into ``ctx``: classes, image entries, then annotations.

    Args:
        ctx: parse context; images are matched by ``file_name`` and claimed, labels are added to it.
        data: the decoded COCO JSON: an object with ``images`` and optional ``categories`` and
            ``annotations``.
    """
    cats: dict[Any, dict[str, Any]] = {}
    for cat in _in_id_order(data.get("categories") or []):
        cats[cat["id"]] = cat
        ctx.add_class(str(cat["name"]), cat["id"] if isinstance(cat["id"], int) else None)
        points = cat.get("keypoints")
        if isinstance(points, list) and points:
            ctx.set_keypoints([str(n) for n in points], from_coco_skeleton(cat.get("skeleton"), len(points)))
    images: dict[Any, tuple[Any, float, float]] = {}
    listed = {im["id"] for im in data["images"] if isinstance(im, dict) and "id" in im}
    for im in data["images"]:
        name = str(im["file_name"])
        rec = ctx.match(name)
        if rec is None or not ctx.claim(rec, name):
            continue
        width, height = declared_size(ctx, rec, im.get("width"), im.get("height"), name)
        images[im["id"]] = (rec, width, height)
    for ann in data.get("annotations") or []:
        entry = images.get(ann.get("image_id"))
        if entry is None:
            if (
                ann.get("image_id") not in listed
            ):  # one the project does not have is already counted as unmatched
                ctx.problem("unknown_image_id", f"image {ann.get('image_id')}")
            continue
        rec, width, height = entry
        label = parse_annotation(ctx, ann, cats, width, height, rec.name)
        if label is not None:
            ctx.add_label(rec, label)


def parse_annotation(
    ctx: ParseContext,
    ann: dict[str, Any],
    cats: dict[Any, dict[str, Any]],
    width: float,
    height: float,
    where: str,
) -> Label | None:
    """Label for one COCO annotation, or None when it cannot be used.

    Args:
        ctx: parse context that records the problems found.
        ann: the COCO annotation: ``category_id``, ``bbox`` (``[x, y, w, h]`` in pixels), ``segmentation`` and
            ``keypoints``.
        cats: the file's categories by id.
        width: width in pixels of the image, to make coordinates relative.
        height: height in pixels of the image, to make coordinates relative.
        where: image name, shown as the example of any problem.

    Returns:
        A label with relative (0..1) geometry; the box comes from ``bbox`` or else from the polygons. None
        when the category is unknown, the annotation is a crowd region or malformed or has no usable geometry.
    """
    if ann.get("iscrowd") in (1, True):
        ctx.problem("crowd_skipped", where)
        return None
    cat = cats.get(ann.get("category_id"))
    if cat is None:
        ctx.problem("unknown_class_id", f"{where}: category {ann.get('category_id')}")
        return None
    name = str(cat["name"])
    try:
        polygons, holes = _shapes(ctx, ann.get("segmentation"), width, height, where)
        keypoints = _keypoints(ctx, ann.get("keypoints"), cat, width, height, where)
        bbox = None
        if ann.get("bbox"):
            x, y, w, h = (float(v) for v in ann["bbox"][:4])
            bbox = ctx.box(x, y, w, h, width, height, where)
    except (TypeError, ValueError, IndexError):
        ctx.problem("invalid_annotation", where)
        return None
    if bbox is None and polygons:
        bbox = bbox_of_points(p for ring in polygons for p in ring)
    if bbox is None and not polygons and not keypoints:
        if not ann.get("bbox") and not ann.get("segmentation") and not ann.get("keypoints"):
            ctx.problem("unsupported_annotation", where)
        return None
    return Label(
        name,
        bbox=bbox,
        polygons=polygons or None,
        holes=holes or None,
        keypoints=keypoints or None,
        attributes=_attribute_values(ann.get("attributes")),
    )


def _attribute_values(raw: Any) -> dict[str, str | float | bool] | None:
    """The attribute values of a COCO annotation (its ``attributes`` object).

    Args:
        raw: the ``attributes`` value, or None.

    Returns:
        ``{name: value}`` of the texts, numbers and bools, without :data:`CVAT_EXTRAS`; None for none.
    """
    if not isinstance(raw, dict):
        return None
    out: dict[str, str | float | bool] = {}
    for name, value in raw.items():
        if str(name).lower() in CVAT_EXTRAS:
            continue
        if isinstance(value, (bool, str)):
            out[str(name)] = value
        elif isinstance(value, (int, float)):
            out[str(name)] = float(value)
    return out or None


def _shapes(
    ctx: ParseContext, seg: Any, width: float, height: float, where: str
) -> tuple[list[list[list[float]]] | None, list[list[list[float]]] | None]:
    """Relative polygon rings and holes of a COCO ``segmentation`` value.

    Args:
        ctx: parse context that records the problems found.
        seg: the ``segmentation`` value: polygon rings (see :func:`_polygons`) or an RLE dict.
        width: width in pixels of the image.
        height: height in pixels of the image.
        where: image name, shown as the example of any problem.

    Returns:
        ``(polygons, holes)``; holes only come from an RLE mask. ``(None, None)`` when there is no usable
        shape (a compressed RLE mask is reported as ``rle_bbox_only``).
    """
    if not isinstance(seg, dict):
        return _polygons(ctx, seg, width, height, where), None
    mask = rle_mask(seg)
    if mask is None:
        ctx.problem("rle_bbox_only", where)
        return None, None
    polygons, holes = mask_rings(mask)
    return polygons or None, holes or None


def rle_mask(seg: dict[str, Any]) -> Any:
    """The pixels of an uncompressed COCO run-length (runs column by column, starting with empty pixels).

    Args:
        seg: ``{"counts": [...], "size": [height, width]}``.

    Returns:
        A ``(height, width)`` boolean array, or None for a compressed run-length (``counts`` a string) or one
        whose runs do not fill the size.

    Raises:
        TypeError: when an item of ``size`` or ``counts`` is not a number.
        ValueError: when an item of ``size`` or ``counts`` is a text that is not a number.
    """
    counts, size = seg.get("counts"), seg.get("size")
    if not isinstance(counts, list) or not isinstance(size, list) or len(size) != 2:
        return None
    height, width = (int(v) for v in size)
    runs = [int(v) for v in counts]
    if height <= 0 or width <= 0 or min(runs, default=0) < 0 or sum(runs) != height * width:
        return None
    flat = numpy.repeat(numpy.arange(len(runs)) % 2 == 1, runs)
    return flat.reshape(width, height).T


def _polygons(
    ctx: ParseContext, seg: Any, width: float, height: float, where: str
) -> list[list[list[float]]] | None:
    """Relative polygon rings of a COCO ``segmentation`` value.

    Args:
        ctx: parse context that records the problems found.
        seg: the ``segmentation`` value: a list of flat rings ``[x1, y1, x2, y2, ...]`` or one flat ring.
        width: width in pixels of the image.
        height: height in pixels of the image.
        where: image name, shown as the example of any problem.

    Returns:
        The rings as lists of relative ``[x, y]`` points, or None when there are no usable ones.
    """
    if not isinstance(seg, list) or not seg:
        return None
    rings_raw = [seg] if all(isinstance(v, (int, float)) for v in seg) else seg
    rings = []
    for raw in rings_raw:
        pts = [(float(a), float(b)) for a, b in zip(raw[0::2], raw[1::2], strict=False)]
        ring = ctx.ring(pts, width, height, where)
        if ring is not None:
            rings.append(ring)
    return rings or None


def _keypoints(
    ctx: ParseContext, flat: Any, cat: dict[str, Any], width: float, height: float, where: str
) -> list[list[float]] | None:
    """Relative keypoints of a COCO ``keypoints`` value.

    Args:
        ctx: parse context that records the problems found.
        flat: flat list ``[x1, y1, v1, x2, y2, v2, ...]`` with pixel coordinates and visibility.
        cat: the category of the object; its ``keypoints`` list gives the expected number of points.
        width: width in pixels of the image.
        height: height in pixels of the image.
        where: image name, shown as the example of any problem.

    Returns:
        Relative ``[x, y, v]`` per point, or None when there are none or a point is unusable.

    Raises:
        ValueError: the list is not made of x, y, v triples.
    """
    if not flat:
        return None
    if len(flat) % 3:
        raise ValueError("keypoints are not x, y, v triples")
    expected = len(cat.get("keypoints") or [])
    if expected and expected != len(flat) // 3:
        ctx.problem("keypoint_count_mismatch", f"{where}: {len(flat) // 3} of {expected}")
    out = []
    for i in range(0, len(flat), 3):
        pt = ctx.point(float(flat[i]), float(flat[i + 1]), float(flat[i + 2]), width, height, where)
        if pt is None:
            return None
        out.append(pt)
    return out
