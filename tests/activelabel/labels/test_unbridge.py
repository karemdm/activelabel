"""Rings and holes of a polygon joined by zero-width bridges (``labels/unbridge.py``, #4490)."""

import cv2
import numpy as np

from activelabel.labels.outlines import mask_rings
from activelabel.labels.unbridge import split_merged
from activelabel.training.workers.rings import merge_shape

LEFT = [[0.1, 0.1], [0.3, 0.1], [0.3, 0.3], [0.1, 0.3]]


def square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``a`` to ``b`` on both axes."""
    return [[a, a], [b, a], [b, b], [a, b]]


def canon(rings):
    """The rings as sets of points, so the start and the direction of a ring do not matter."""
    return {frozenset(map(tuple, ring)) for ring in rings}


def fill(rings, holes, size):
    """Fill the rings, then empty the holes (how the AL paints an object)."""
    mask = np.zeros((size, size), np.uint8)
    for group, value in ((rings, 1), (holes, 0)):
        for ring in group:
            cv2.fillPoly(mask, [(np.asarray(ring) * size).astype(np.int32).reshape(-1, 1, 2)], value)
    return mask.astype(bool)


def test_split_merged_is_the_inverse_of_merge_shape_for_a_hole_an_island_and_two_pieces():
    """#4490: the rings and holes the export joined come back, and fill the same pixels."""
    size = 64
    mask = np.zeros((size, size), bool)
    mask[8:56, 8:56], mask[20:44, 20:44], mask[28:36, 28:36] = True, False, True
    mask[2:6, 2:6] = True  # a second piece
    polygons, holes = mask_rings(mask)
    rings, cut = split_merged(merge_shape(polygons, holes))
    assert canon(rings) == canon(polygons) and canon(cut) == canon(holes)
    assert len(rings) == 3 and len(cut) == 1
    assert (fill(rings, cut, size) == fill(polygons, holes, size)).all()


def test_split_merged_keeps_a_ring_without_a_bridge_and_cuts_a_plain_hole():
    assert split_merged(LEFT) == ([LEFT], [])
    rings, holes = split_merged(merge_shape([square(0.0, 10.0)], [square(2.0, 8.0)]))
    assert canon(rings) == canon([square(0.0, 10.0)]) and canon(holes) == canon([square(2.0, 8.0)])
    assert split_merged([[0.0, 0.0], [1.0, 1.0], [2.0, 2.0]]) == ([], [])  # no area
