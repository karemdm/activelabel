"""Rings of an object in several parts joined into one, for formats with one polygon per object.

YOLO label files hold one polygon per line and every line is an object: an object in several parts (several
rings in one label) would become several objects. :func:`merge_rings` joins the rings into one by a zero-width
bridge between the closest points of each new ring and the rings already joined: the path goes out along the
bridge, around the new ring and back along the same bridge. The bridge has no area, so the joined ring fills
the same pixels as the separate rings when they do not overlap (each crossing of a bridge is undone on the way
back). :func:`merge_shape` joins the holes of an object too, each wound against its rings, so the joined ring
leaves the holes empty by the even-odd and by the non-zero fill rule alike. :func:`clip_ring` cuts a ring to a
rectangle (a tile, or the square input of a center crop).

Standalone like the workers, with the standard library only, so ActiveLabel itself (the YOLO export) and the
training environment (the YOLO worker) share it.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence

Ring = list[list[float]]
Point = tuple[float, float]


def closest_points(first: Ring, second: Ring) -> tuple[int, int]:
    """Indexes of the closest pair of points of two rings (the first pair found on a tie).

    Args:
        first: points ``[x, y]`` (at least one).
        second: points ``[x, y]`` (at least one).

    Returns:
        ``(i, j)``: the point ``first[i]`` is the closest to ``second[j]`` of all pairs.
    """
    best, at = float("inf"), (0, 0)
    for i, (x0, y0) in enumerate(first):
        for j, (x1, y1) in enumerate(second):
            distance = (x1 - x0) ** 2 + (y1 - y0) ** 2
            if distance < best:
                best, at = distance, (i, j)
    return at


def merge_rings(rings: list[list[list[float]]]) -> Ring:
    """One ring that runs through every ring of an object, joined by zero-width bridges.

    Rings under 3 points are left out. Each ring is joined, in order, to the rings joined before it at their
    closest pair of points (:func:`closest_points`). A single ring comes back as it is.

    Args:
        rings: rings of ``[x, y]`` points (relative or absolute; extra values per point are dropped).

    Returns:
        The joined ring (empty when no ring has 3 points).
    """
    usable = [[[float(p[0]), float(p[1])] for p in ring] for ring in rings if len(ring) >= 3]
    if not usable:
        return []
    merged = usable[0]
    for ring in usable[1:]:
        i, j = closest_points(merged, ring)
        merged = merged[: i + 1] + ring[j:] + ring[: j + 1] + merged[i:]
    return merged


def signed_area(ring: Ring) -> float:
    """Signed area of a ring (shoelace formula): positive one way round, negative the other.

    Args:
        ring: points ``[x, y]``.

    Returns:
        The signed area (0 for fewer than 3 points).
    """
    total = 0.0
    for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1], strict=True):
        total += x0 * y1 - x1 * y0
    return total / 2 if len(ring) >= 3 else 0.0


def covers(ring: Ring, point: Point) -> bool:
    """Whether a point is inside a ring by the even-odd rule.

    A ray to the right of the point crosses the ring an odd number of times.

    Args:
        ring: points ``[x, y]``.
        point: ``(x, y)``, not on an edge of the ring.

    Returns:
        True when the point is inside.
    """
    x, y = point
    inside = False
    for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1], strict=True):
        if (y0 > y) != (y1 > y) and x < x0 + (x1 - x0) * (y - y0) / (y1 - y0):
            inside = not inside
    return inside


def inner_point(ring: Ring) -> Point:
    """A point just inside a ring: the middle of its longest edge, moved a hair towards the inside.

    Args:
        ring: at least 3 points ``[x, y]`` with some area.

    Returns:
        ``(x, y)`` a millionth of the edge's length off it, on the side its winding fills.
    """
    edges = list(zip(ring, ring[1:] + ring[:1], strict=True))
    (x0, y0), (x1, y1) = max(edges, key=lambda e: (e[1][0] - e[0][0]) ** 2 + (e[1][1] - e[0][1]) ** 2)
    side = 1e-6 if signed_area(ring) > 0 else -1e-6
    return (x0 + x1) / 2 - (y1 - y0) * side, (y0 + y1) / 2 + (x1 - x0) * side


def within(inner: Ring, outer: Ring) -> bool:
    """Whether the extent of a ring lies inside the extent of another.

    Args:
        inner: points ``[x, y]``.
        outer: points ``[x, y]``.

    Returns:
        True when no point of ``inner`` is beyond the smallest and largest ``x`` and ``y`` of ``outer``.
    """
    xs, ys = [p[0] for p in outer], [p[1] for p in outer]
    return all(min(xs) <= x <= max(xs) and min(ys) <= y <= max(ys) for x, y in inner)


def holds(other: Ring, ring: Ring, earlier: bool) -> bool:
    """Whether another ring of an object may hold a ring: its extent holds the ring's.

    Of two rings of the same extent the earlier holds the later, so a ring drawn twice keeps one copy.

    Args:
        other: the other ring.
        ring: the ring.
        earlier: whether ``other`` comes before ``ring`` in the object.

    Returns:
        True when ``other`` is counted around ``ring``.
    """
    return within(ring, other) and (earlier or not within(other, ring))


def filled_rings(rings: list[Ring], holes: list[Ring]) -> list[Ring]:
    """The rings that one even-odd fill of the rings and holes needs to fill the rings less the holes (#4360).

    A ring inside another ring of the object adds nothing to them, but the even-odd rule would make it a hole,
    unless a hole lies between the two. A ring is kept when its inside is covered by an even number of the
    other rings (those that may hold it, :func:`holds`) and holes: an island inside a plain hole (painted with
    the Brush, #4488, or read from a mask by :func:`activelabel.labels.outlines.mask_rings`, #4513) is kept,
    an island inside a hole that goes round it (as masks were read before) is left to the ring around it.

    Args:
        rings: rings of at least 3 ``[x, y]`` points.
        holes: rings of at least 3 ``[x, y]`` points cut out of them.

    Returns:
        The rings kept, in order.
    """
    kept = []
    for at, ring in enumerate(rings):
        if not signed_area(ring):
            kept.append(ring)
            continue
        point = inner_point(ring)
        around = sum(
            covers(other, point) for k, other in enumerate(rings) if k != at and holds(other, ring, k < at)
        )
        if (around + sum(covers(hole, point) for hole in holes)) % 2 == 0:
            kept.append(ring)
    return kept


def merge_shape(rings: list[list[list[float]]], holes: list[list[list[float]]] | None) -> Ring:
    """One ring for an object with holes (#1663): its rings and its holes joined by :func:`merge_rings`.

    Each hole is turned to wind against the first ring, so the joined ring fills the object less its holes by
    the even-odd rule of ``cv2.fillPoly`` (the fill of the YOLO training) and by the non-zero rule. A ring
    that such a fill would turn into a hole (inside another ring of the object) is left out
    (:func:`filled_rings`).

    Args:
        rings: rings of ``[x, y]`` points of the object.
        holes: rings of ``[x, y]`` points cut out of it (``None`` or empty: the rings alone).

    Returns:
        The joined ring (empty when no ring has 3 points).
    """
    usable = [[[float(p[0]), float(p[1])] for p in ring] for ring in rings if len(ring) >= 3]
    cut = [[[float(p[0]), float(p[1])] for p in ring] for ring in holes or [] if len(ring) >= 3]
    usable = filled_rings(usable, cut)
    if not usable or not cut:
        return merge_rings(usable)
    sign = signed_area(usable[0]) > 0
    turned = [ring[::-1] if (signed_area(ring) > 0) == sign else ring for ring in cut]
    return merge_rings(usable + turned)


def _clip_side(
    points: list[Point], inside: Callable[[Point], bool], cross: Callable[[Point, Point], Point]
) -> list[Point]:
    """One step of Sutherland-Hodgman: a ring clipped by one side of a rectangle.

    Args:
        points: the ring.
        inside: whether a point is on the kept side.
        cross: where the segment between two points crosses the side.

    Returns:
        The clipped ring (possibly empty).
    """
    out: list[Point] = []
    for i, current in enumerate(points):
        previous = points[i - 1]
        if inside(current):
            if not inside(previous):
                out.append(cross(previous, current))
            out.append(current)
        elif inside(previous):
            out.append(cross(previous, current))
    return out


def _at_x(a: Point, b: Point, x: float) -> Point:
    """Where the segment ``a``-``b`` crosses the vertical line at ``x``.

    Args:
        a: one end.
        b: the other end (its ``x`` differs from ``a``'s).
        x: the line.

    Returns:
        The crossing point.
    """
    return x, a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0])


def _at_y(a: Point, b: Point, y: float) -> Point:
    """Where the segment ``a``-``b`` crosses the horizontal line at ``y``.

    Args:
        a: one end.
        b: the other end (its ``y`` differs from ``a``'s).
        y: the line.

    Returns:
        The crossing point.
    """
    return a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]), y


def clip_ring(points: Sequence[Sequence[float]], box: tuple[float, float, float, float]) -> list[Point]:
    """A polygon ring clipped to a rectangle (Sutherland-Hodgman; the rectangle is convex).

    Used for a tile of a large photo (#331) and for the square input of a center crop (#3839).

    Args:
        points: the ring, ``[x, y]`` points (extra values per point are dropped).
        box: ``(x0, y0, x1, y1)``, in the units of the points.

    Returns:
        The part of the ring inside the rectangle (empty when none).
    """
    x0, y0, x1, y1 = box
    ring: list[Point] = [(float(p[0]), float(p[1])) for p in points]
    for inside, cross in (
        (lambda p: p[0] >= x0, lambda a, b: _at_x(a, b, x0)),
        (lambda p: p[0] <= x1, lambda a, b: _at_x(a, b, x1)),
        (lambda p: p[1] >= y0, lambda a, b: _at_y(a, b, y0)),
        (lambda p: p[1] <= y1, lambda a, b: _at_y(a, b, y1)),
    ):
        if not ring:
            break
        ring = _clip_side(ring, inside, cross)
    return ring
