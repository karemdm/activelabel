"""Rings and holes of a polygon the YOLO export joined into one ring by zero-width bridges (#4490).

``merge_shape`` (``training/workers/rings.py``) writes an object with several parts or holes as one ring: the
path goes out along a bridge, round the next loop and back along the same bridge. :func:`split_merged` is its
inverse: it cuts every bridge and sorts the loops into rings and holes by even-odd nesting, so the export and
the import of the application give back the same object.
"""

from __future__ import annotations

import numpy

from activelabel.labels.outlines import bridged

Ring = list[list[float]]
Edge = tuple[tuple[float, float], tuple[float, float]]


def _area(ring: Ring) -> float:
    """Signed area of a ring (shoelace formula).

    Args:
        ring: points ``[x, y]``.

    Returns:
        The area, positive one way round and negative the other.
    """
    total = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:] + ring[:1], strict=True))
    return total / 2


def _covers(ring: Ring, point: tuple[float, float]) -> bool:
    """Whether a point is inside a ring by the even-odd rule.

    Args:
        ring: points ``[x, y]``.
        point: ``(x, y)``, not on an edge of the ring.

    Returns:
        True when a ray to the right of the point crosses the ring an odd number of times.
    """
    x, y = point
    inside = False
    for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1], strict=True):
        if (y0 > y) != (y1 > y) and x < x0 + (x1 - x0) * (y - y0) / (y1 - y0):
            inside = not inside
    return inside


def _inner_point(ring: Ring) -> tuple[float, float]:
    """A point just inside a ring: the middle of its longest edge, moved a hair towards the inside.

    Args:
        ring: at least 3 points with some area.

    Returns:
        ``(x, y)`` a millionth of the edge's length off it, on the side the winding of the ring fills.
    """
    edges = list(zip(ring, ring[1:] + ring[:1], strict=True))
    (x0, y0), (x1, y1) = max(edges, key=lambda e: (e[1][0] - e[0][0]) ** 2 + (e[1][1] - e[0][1]) ** 2)
    side = 1e-6 if _area(ring) > 0 else -1e-6
    return (x0 + x1) / 2 - (y1 - y0) * side, (y0 + y1) / 2 + (x1 - x0) * side


def _cut_bridge(ring: Ring) -> tuple[Ring, Ring] | None:
    """Cut a ring at the first zero-width bridge: an edge that the ring walks again the other way.

    Args:
        ring: points ``[x, y]``.

    Returns:
        ``(rest, loop)``: the ring without the bridge and the loop the bridge led round, or None when no
        edge is walked back.
    """
    count = len(ring)
    at: dict[Edge, list[int]] = {}
    for i in range(count):
        a, b = ring[i], ring[(i + 1) % count]
        at.setdefault(((a[0], a[1]), (b[0], b[1])), []).append(i)
    for p in range(count):
        a, b = ring[p], ring[(p + 1) % count]
        if a == b:
            continue
        for q in at.get(((b[0], b[1]), (a[0], a[1])), []):
            if q > p:
                return ring[: p + 1] + ring[q + 2 :], ring[p + 1 : q]
    return None


def split_merged(ring: Ring) -> tuple[list[Ring], list[Ring]]:
    """The rings and holes of one ring joined by zero-width bridges, the inverse of ``merge_shape``.

    Every bridge is cut, which leaves the loops of the object. A loop inside an even number of the others is
    a ring, one inside an odd number a hole (the even-odd rule the joined ring is filled by). A hole goes
    round the rings inside it, as ``mask_rings`` traces it (#4313), so that filling the rings and then
    emptying the holes gives the object. A ring without a bridge comes back as it is.

    Args:
        ring: points ``[x, y]`` of a YOLO-seg line.

    Returns:
        ``(rings, holes)``: loops of at least 3 points with some area, the first ring first.
    """
    loops: list[Ring] = []
    todo = [[[float(p[0]), float(p[1])] for p in ring]]
    while todo:
        current = todo.pop(0)
        cut = _cut_bridge(current)
        if cut is None:
            loops.append(current)
        else:
            todo[:0] = list(cut)
    loops = [loop for loop in loops if len(loop) >= 3 and _area(loop)]
    points = [_inner_point(loop) for loop in loops]
    depth = [sum(_covers(o, points[i]) for k, o in enumerate(loops) if k != i) for i in range(len(loops))]
    holes = []
    for at, loop in enumerate(loops):
        if depth[at] % 2 == 0:
            continue
        joined = numpy.asarray(loop)
        for k, other in enumerate(loops):
            if depth[k] == depth[at] + 1 and _covers(loop, points[k]):
                joined = bridged(joined, numpy.asarray(other))
        holes.append(joined.tolist())
    return [loop for loop, d in zip(loops, depth, strict=True) if d % 2 == 0], holes
