"""Boxes of labels: the bounding box of any label and the overlap of two boxes."""

from __future__ import annotations

from collections.abc import Iterable, Sequence

from activelabel.labels.model import Label


def points_box(points: Iterable[Sequence[float]]) -> list[float]:
    """Bounding box of some points.

    Args:
        points: ``[x, y, ...]`` points (at least one).

    Returns:
        The box ``[x, y, width, height]`` that encloses every point.
    """
    xs, ys = [], []
    for point in points:
        xs.append(point[0])
        ys.append(point[1])
    return [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)]


def rings_box(rings: Iterable[Iterable[Sequence[float]]]) -> list[float]:
    """Bounding box of some polygon rings.

    Args:
        rings: rings of ``[x, y]`` points (at least one point in all).

    Returns:
        The box ``[x, y, width, height]`` that encloses every point.
    """
    return points_box(point for ring in rings for point in ring)


def label_box(label: Label) -> list[float] | None:
    """Bounding box of a label, taken from its box, polygons or visible keypoints.

    Args:
        label: the label.

    Returns:
        ``[x, y, w, h]``, or None when the label has no geometry.
    """
    if label.bbox:
        return label.bbox
    points: list[list[float]] = []
    if label.polygons:
        points = [p for ring in label.polygons for p in ring]
    elif label.keypoints:
        points = [p for p in label.keypoints if p[2] > 0]
    if not points:
        return None
    return points_box(points)


def box_iou(a: list[float], b: list[float]) -> float:
    """Intersection over union of two boxes.

    Args:
        a: first box ``[x, y, w, h]``.
        b: second box ``[x, y, w, h]``.

    Returns:
        A value from 0 to 1 (two empty boxes at the same place count as 1).
    """
    ix = max(0.0, min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = a[2] * a[3] + b[2] * b[3] - inter
    if union <= 0:
        return 1.0 if a == b else 0.0
    return inter / union
