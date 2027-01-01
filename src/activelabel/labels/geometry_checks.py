"""The geometry checks of the labels of an image (#4079), on the server, as the annotator runs them.

The same five checks as ``cv/annotator/shapes/geometry_checks.js`` and Continuous Learning
(``labeling/checks/issues.py``, ``box_checks.py``, ``shape_checks.py``, ``shapes/crossing.py``): a very small
box or polygon, two boxes of one class almost the same, a box inside another of its class, an outline that
crosses itself and a polygon in many tiny loose pieces. A finding ignored on the strip
(``labels.geometry_ignores``) does not count. They read the labels of a person (a suggestion of a
model is left out) and never change one. The thresholds are kept per project (``Project.geometry_limits``, set
in the project settings); a project that never changed them keeps none and uses the defaults. Whether a ring
crosses itself is kept in memory by its vertices, so listing the images again does not measure the polygons
that did not change.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, fields
from functools import lru_cache
from typing import Any

import numpy as np
from numpy.typing import NDArray

from activelabel.core.errors import CodedError
from activelabel.labels.geometry_ignores import Ignore, is_ignored
from activelabel.labels.model import Label, is_preannotation

MIN_AREA = 0.0005  # 0.05% of the image (issues.py ``MIN_AREA_SHARE``)
DUPLICATE_IOU = 0.9
ISLAND_PIXELS = 16  # a piece of a polygon with fewer pixels is a tiny loose piece
ISLAND_COUNT = 5  # a polygon with this many tiny loose pieces or more is flagged
EDGE = 1e-6  # stored coordinates are rounded: a side on another side may read this much off
CROSSING_CACHE = 65_536  # rings whose crossing stays in memory
WHOLE_TABLE = 1500  # a ring of up to this many vertices has every pair of edges checked at once

#: The range of each threshold, as the settings accept it (Continuous Learning ``checks/settings.py``).
RANGES: dict[str, tuple[float, float]] = {
    "min_area": (0.0, 1.0),
    "duplicate_iou": (0.0, 1.0),
    "island_pixels": (1, 100_000_000),
    "island_count": (1, 100_000),
}

Ring = Sequence[Sequence[float]]
Edges = NDArray[np.float64]


@dataclass(frozen=True)
class Limits:
    """The thresholds of the checks.

    Attributes:
        min_area: the share of the image (0 to 1) under which a box or polygon is very small.
        duplicate_iou: the IoU above which two boxes of one class are duplicates.
        island_pixels: a piece of a polygon with fewer pixels than this is a tiny loose piece.
        island_count: how many tiny loose pieces make a polygon be flagged.
    """

    min_area: float = MIN_AREA
    duplicate_iou: float = DUPLICATE_IOU
    island_pixels: int = ISLAND_PIXELS
    island_count: int = ISLAND_COUNT


def limits_of(data: object) -> Limits:
    """Read stored thresholds: the default for each one missing, of a wrong kind or out of range.

    Args:
        data: the ``geometry_limits`` of a project.

    Returns:
        The thresholds.
    """
    if not isinstance(data, Mapping):
        return Limits()
    found: dict[str, Any] = {}
    for item in fields(Limits):
        value = data.get(item.name)
        if isinstance(value, bool) or not isinstance(value, int | float):
            continue
        low, high = RANGES[item.name]
        if low <= value <= high:
            found[item.name] = int(value) if item.name.startswith("island") else float(value)
    return Limits(**found)


def check_limits(data: object) -> dict[str, float | int]:
    """Check thresholds sent from the settings and give what the project keeps.

    Args:
        data: ``{min_area, duplicate_iou, island_pixels, island_count}``; a missing one keeps its default.

    Returns:
        The thresholds that differ from the defaults (empty: every default, nothing kept).

    Raises:
        CodedError: ``geometry_limits_invalid`` (params ``field``, ``min``, ``max``) for an unknown field, a
            value that is not a number, out of range, or not whole for a count.
    """
    if not isinstance(data, Mapping):
        raise CodedError(
            "geometry_limits_invalid", "The geometry limits are not valid.", field="", min=0, max=0
        )
    for key, value in data.items():
        low, high = RANGES.get(str(key), (0, 0))
        whole = str(key).startswith("island")
        bad = isinstance(value, bool) or not isinstance(value, int | float) or not low <= value <= high
        if key not in RANGES or bad or (whole and float(value) != int(value)):
            raise CodedError(
                "geometry_limits_invalid",
                f"Use a number from {low:g} to {high:g} for {key}.",
                field=str(key),
                min=low,
                max=high,
            )
    kept = asdict(limits_of(data))
    defaults = asdict(Limits())
    return {key: value for key, value in kept.items() if value != defaults[key]}


def ring_area(ring: Ring) -> float:
    """Give the area of a ring by the shoelace formula, always positive.

    Args:
        ring: the vertices.

    Returns:
        The area, in the unit of the vertices squared.
    """
    twice = 0.0
    for i, (x1, y1) in enumerate(ring):
        x2, y2 = ring[(i + 1) % len(ring)]
        twice += x1 * y2 - x2 * y1
    return abs(twice) / 2


def box_iou(a: Sequence[float], b: Sequence[float]) -> float:
    """Give the IoU of two boxes, 0 for two empty ones (as the annotator counts it).

    Args:
        a: ``[x, y, w, h]``.
        b: ``[x, y, w, h]``.

    Returns:
        From 0 to 1.
    """
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    inter = max(0.0, w) * max(0.0, h)
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def contains(outer: Sequence[float], inner: Sequence[float]) -> bool:
    """Tell whether a box lies fully inside another (sharing a side counts as inside).

    Args:
        outer: ``[x, y, w, h]``.
        inner: ``[x, y, w, h]``.

    Returns:
        True when every side of ``inner`` is within ``outer``.
    """
    return (
        inner[0] >= outer[0] - EDGE
        and inner[1] >= outer[1] - EDGE
        and inner[0] + inner[2] <= outer[0] + outer[2] + EDGE
        and inner[1] + inner[3] <= outer[1] + outer[3] + EDGE
    )


def _side(first: Edges, second: Edges, third: Edges) -> Edges:
    """Give the side a point is on of the line through two points (the cross product), row by row.

    Args:
        first: ``(n, 2)`` start of each line.
        second: ``(n, 2)`` end of each line.
        third: ``(n, 2)`` the point.

    Returns:
        Positive on one side, negative on the other, 0 on the line.
    """
    return (second[:, 0] - first[:, 0]) * (third[:, 1] - first[:, 1]) - (second[:, 1] - first[:, 1]) * (
        third[:, 0] - first[:, 0]
    )


def _within(first: Edges, second: Edges, third: Edges) -> NDArray[np.bool_]:
    """Tell whether points on the line of a segment are within its ends, row by row.

    Args:
        first: ``(n, 2)`` start of each segment.
        second: ``(n, 2)`` end of each segment.
        third: ``(n, 2)`` the points.

    Returns:
        True inside the bounding box of the segment.
    """
    inside_x = (np.minimum(first[:, 0], second[:, 0]) <= third[:, 0]) & (
        third[:, 0] <= np.maximum(first[:, 0], second[:, 0])
    )
    inside_y = (np.minimum(first[:, 1], second[:, 1]) <= third[:, 1]) & (
        third[:, 1] <= np.maximum(first[:, 1], second[:, 1])
    )
    return inside_x & inside_y


@lru_cache(maxsize=CROSSING_CACHE)
def _crosses(points: tuple[tuple[float, float], ...]) -> bool:
    """Tell whether a closed ring crosses itself (kept by its vertices).

    Args:
        points: the vertices, in order (the last joins the first).

    Returns:
        True when two edges that are not neighbours cut or touch each other.
    """
    count = len(points)
    if count < 4:
        return False
    starts = np.asarray(points, dtype=np.float64)
    ends = np.roll(starts, -1, axis=0)
    if count <= WHOLE_TABLE:  # every pair at once
        first, second = np.triu_indices(count, k=2)
        keep = ~((first == 0) & (second == count - 1))  # the last edge follows the first
        return _meet(starts, ends, first[keep], second[keep])
    for edge in range(count - 2):  # a long ring: one edge against the later ones, never a table of every pair
        later = np.arange(edge + 2, count - 1 if edge == 0 else count)
        if _meet(starts, ends, np.full(len(later), edge), later):
            return True
    return False


def _meet(starts: Edges, ends: Edges, first: NDArray[np.intp], second: NDArray[np.intp]) -> bool:
    """Tell whether any pair of edges of a ring cuts or touches, the pairs given by their indices.

    Args:
        starts: ``(n, 2)`` the start of each edge.
        ends: ``(n, 2)`` the end of each edge.
        first: the first edge of each pair.
        second: the second edge of each pair.

    Returns:
        True when one pair meets.
    """
    a, b, c, d = starts[first], ends[first], starts[second], ends[second]
    d1, d2, d3, d4 = _side(c, d, a), _side(c, d, b), _side(a, b, c), _side(a, b, d)
    proper = (d1 * d2 < 0) & (d3 * d4 < 0)
    touching = (
        ((d1 == 0) & _within(c, d, a))
        | ((d2 == 0) & _within(c, d, b))
        | ((d3 == 0) & _within(a, b, c))
        | ((d4 == 0) & _within(a, b, d))
    )
    return bool(np.any(proper | touching))


def ring_crosses(ring: Ring) -> bool:
    """Tell whether a closed ring crosses itself, as ``polygon_crossing.js`` ``ringCrosses``.

    Args:
        ring: the vertices, in order (the last joins the first).

    Returns:
        True when two edges that are not neighbours cut or touch each other.
    """
    return _crosses(tuple((float(p[0]), float(p[1])) for p in ring))


def _box_issues(boxes: list[tuple[str, list[float]]], limits: Limits) -> list[tuple[str, int]]:
    """Find the findings of the boxes: very small, duplicate, inside another of its class.

    Args:
        boxes: ``(class, [x, y, w, h])`` of each box.
        limits: the thresholds.

    Returns:
        ``(kind, place in boxes)`` of each finding.
    """
    found = [
        ("tiny", i) for i, (_, box) in enumerate(boxes) if max(box[2], 0) * max(box[3], 0) < limits.min_area
    ]
    for later, (name, box) in enumerate(boxes):
        for other_name, other in boxes[:later]:
            if other_name == name and box_iou(box, other) > limits.duplicate_iou:
                found.append(("duplicate", later))
    for index, (name, box) in enumerate(boxes):
        for other_index, (other_name, other) in enumerate(boxes):
            if other_index == index or other_name != name or not contains(other, box):
                continue
            if box_iou(box, other) <= limits.duplicate_iou:
                found.append(("inside", index))
    return found


def _polygon_issues(
    rings: Sequence[Ring], holes: Sequence[Ring], size: tuple[int, int], limits: Limits
) -> list[str]:
    """Find the findings of one polygon: very small, an outline that crosses itself, tiny loose pieces.

    Args:
        rings: its outer rings.
        holes: its holes.
        size: the image in pixels (no loose piece check without it).
        limits: the thresholds.

    Returns:
        The kind of each finding.
    """
    areas = [ring_area(ring) for ring in rings]
    area = max(0.0, sum(areas) - sum(ring_area(hole) for hole in holes))
    found = ["tiny"] if area < limits.min_area else []
    if any(ring_crosses(ring) for ring in [*rings, *holes]):
        found.append("self_intersection")
    width, height = size
    if width and height and len(rings) > 1:
        pixels = [a * width * height for a in areas]
        largest = pixels.index(max(pixels))
        tiny = sum(1 for i, p in enumerate(pixels) if i != largest and p < limits.island_pixels)
        if tiny >= limits.island_count:
            found.append("islands")
    return found


def _is_ring(ring: object) -> bool:
    """Tell whether a stored ring has enough vertices to be one.

    Args:
        ring: the stored ring.

    Returns:
        True for a list of three vertices or more.
    """
    return isinstance(ring, list) and len(ring) >= 3


def geometry_findings(
    labels: Sequence[Label], size: tuple[int, int], limits: Limits
) -> list[tuple[str, Label]]:
    """The geometry findings of the labels of one image, as the annotator's strip lists them.

    Args:
        labels: the labels of the image (the suggestions of a model are left out).
        size: ``(width, height)`` of the image in pixels (0 when unknown).
        limits: the thresholds.

    Returns:
        ``(kind, label)`` of each finding.
    """
    mine = [lb for lb in labels if not is_preannotation(lb) and lb.score is None]
    shaped = [lb for lb in mine if lb.polygons and any(_is_ring(r) for r in lb.polygons)]
    outlined = {id(lb) for lb in shaped}
    boxed = [lb for lb in mine if id(lb) not in outlined and lb.bbox and len(lb.bbox) == 4]
    found = [
        (kind, boxed[i]) for kind, i in _box_issues([(lb.label, list(lb.bbox or [])) for lb in boxed], limits)
    ]
    for lb in shaped:
        rings = [r for r in lb.polygons or [] if _is_ring(r)]
        holes = [r for r in lb.holes or [] if _is_ring(r)]
        found.extend((kind, lb) for kind in _polygon_issues(rings, holes, size, limits))
    return found


def geometry_count(
    labels: Sequence[Label], size: tuple[int, int], limits: Limits, ignored: Sequence[Ignore] = ()
) -> int:
    """Count the geometry findings of the labels of one image, as the annotator's strip lists them.

    Args:
        labels: the labels of the image (the suggestions of a model are left out).
        size: ``(width, height)`` of the image in pixels (0 when unknown).
        limits: the thresholds.
        ignored: the findings of the image ignored on the strip (``labels.geometry_ignores``), left out.

    Returns:
        How many findings the image has (0: none).
    """
    return sum(1 for kind, lb in geometry_findings(labels, size, limits) if not is_ignored(ignored, kind, lb))
