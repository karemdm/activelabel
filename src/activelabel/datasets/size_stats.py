"""Image and object sizes of a dataset version, for the size suggestions of the training dialog (#977).

Read from the manifest (width and height of each image) and the version's copy of the labels (boxes, or the
outline of polygons), without opening an image. The dialog compares them with the model's input size: a
median short side well below it suggests a smaller ``image_size``, and objects that a resize to that size
leaves at a few pixels suggest training on tiles.
"""

from __future__ import annotations

from statistics import median
from typing import Any


def object_side(label: dict[str, Any], width: int, height: int) -> float | None:
    """The shorter side, in pixels of the image, of an object's box (of the outline of its polygons).

    Args:
        label: a label as the version stores it (``bbox`` or ``polygons`` in relative coordinates).
        width: width of the image in pixels.
        height: height of the image in pixels.

    Returns:
        The shorter side of the box in pixels, or ``None`` for a label without a shape (an image class).
    """
    bbox = label.get("bbox")
    if bbox:
        return min(float(bbox[2]) * width, float(bbox[3]) * height)
    points = [p for ring in label.get("polygons") or [] for p in ring]
    if not points:
        return None
    xs, ys = [float(p[0]) for p in points], [float(p[1]) for p in points]
    return min((max(xs) - min(xs)) * width, (max(ys) - min(ys)) * height)


def size_stats(sizes: dict[str, tuple[int, int]], labels: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    """Median sizes of the images and of their objects.

    Args:
        sizes: image id -> ``(width, height)`` in pixels, from the manifest.
        labels: image id -> its labels, the version's copy (its keys are the images of the version).

    Returns:
        ``images`` (the images of the version with a known size), ``short_side`` (median shorter side, in
        pixels), ``objects`` (boxes and outlines counted), ``object_px`` (median shorter side of an object,
        in pixels of its image) and ``object_scale`` (median of that side over the longer side of its image:
        times the input size, the object's pixels after the image is resized to that size). Medians are
        ``None`` without images or objects.
    """
    shorts: list[int] = []
    sides: list[float] = []
    scales: list[float] = []
    for image_id, items in labels.items():
        if image_id not in sizes:
            continue
        width, height = sizes[image_id]
        if width <= 0 or height <= 0:
            continue
        shorts.append(min(width, height))
        for label in items or []:
            side = object_side(label, width, height)
            if side is not None and side > 0:
                sides.append(side)
                scales.append(side / max(width, height))
    return {
        "images": len(shorts),
        "short_side": round(median(shorts)) if shorts else None,
        "objects": len(sides),
        "object_px": round(median(sides), 1) if sides else None,
        "object_scale": round(median(scales), 6) if scales else None,
    }
