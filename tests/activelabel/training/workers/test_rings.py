"""Rings of an object in several parts joined into one (``training/workers/rings.py``, #880)."""

import cv2
import numpy as np
import pytest
from worker_loader import load_worker

from activelabel.labels.outlines import mask_rings
from activelabel.training.workers.rings import (
    clip_ring,
    closest_points,
    covers,
    filled_rings,
    inner_point,
    merge_rings,
    merge_shape,
    signed_area,
)

LEFT = [[0.1, 0.1], [0.3, 0.1], [0.3, 0.3], [0.1, 0.3]]
RIGHT = [[0.6, 0.5], [0.9, 0.5], [0.9, 0.9], [0.6, 0.9]]


def test_closest_points_take_the_first_pair_on_a_tie():
    assert closest_points(LEFT, RIGHT) == (2, 0)
    assert closest_points([[0, 0], [1, 0]], [[0, 1], [1, 1]]) == (0, 0)


def test_merge_rings_bridges_out_and_back():
    merged = merge_rings([LEFT, RIGHT])
    assert merged == [*LEFT[:3], *RIGHT, RIGHT[0], *LEFT[2:]]
    assert merge_rings([LEFT]) == LEFT
    assert merge_rings([[[0, 0], [1, 1]], LEFT]) == LEFT  # a ring under 3 points is left out
    assert merge_rings([]) == [] and merge_rings([[[0, 0], [1, 1]]]) == []
    assert merge_rings([[[0.1, 0.2, 2], [0.3, 0.2, 2], [0.3, 0.4, 2]]]) == [
        [0.1, 0.2],
        [0.3, 0.2],
        [0.3, 0.4],
    ]


@pytest.mark.parametrize("order", [(0, 1, 2), (2, 0, 1)])
def test_the_joined_ring_fills_the_same_pixels_as_the_parts(order):
    """The bridges have no area: the pixels of the joined ring are those of the separate rings."""
    common = load_worker("common")
    small = [[0.45, 0.05], [0.55, 0.05], [0.5, 0.2]]
    rings = [[LEFT, RIGHT, small][k] for k in order]
    separate = common.fill_rings(rings, 64, 48)
    joined = common.fill_rings([merge_rings(rings)], 64, 48)
    assert separate.sum() > 0 and np.array_equal(joined, separate)


def test_merge_shape_keeps_the_hole_empty_by_both_fill_rules():
    outer = [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]]
    hole = [[1.0, 1.0], [2.0, 1.0], [2.0, 2.0], [1.0, 2.0]]
    assert merge_shape([outer], None) == merge_rings([outer])
    joined = merge_shape([outer], [hole])
    assert len(joined) == len(outer) + len(hole) + 2
    assert abs(signed_area(joined)) == pytest.approx(15.0)
    assert merge_shape([outer], [hole[::-1]]) == merge_shape([outer], [hole])
    assert merge_shape([], [hole]) == []


def square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``a`` to ``b`` on both axes."""
    return [[a, a], [b, a], [b, b], [a, b]]


def ultralytics_fill(ring: list[list[float]], size: int) -> np.ndarray:
    """Fill a relative YOLO-seg ring as Ultralytics' ``polygon2mask`` does (``cv2.fillPoly``, int32)."""
    mask = np.zeros((size, size), np.uint8)
    cv2.fillPoly(mask, [(np.asarray(ring) * size).astype(np.int32).reshape(-1, 1, 2)], 1)
    return mask.astype(bool)


def test_inner_point_lies_inside_the_ring_either_way_round():
    ring = square(0.0, 4.0)
    for turn in (ring, ring[::-1]):
        assert covers(turn, inner_point(turn))
    assert not covers(ring, (5.0, 1.0)) and covers(ring, (1.0, 1.0))


def test_filled_rings_leave_out_a_ring_the_even_odd_fill_would_empty():
    """#4360: a ring inside another ring is kept only when a hole drawn without it lies between the two."""
    outer, hole, island = square(0.0, 10.0), square(2.0, 8.0), square(4.0, 6.0)
    around = [*square(2.0, 8.0), [2.0, 4.0], *square(4.0, 6.0)[::-1], [4.0, 4.0], [2.0, 4.0]]
    assert filled_rings([outer, island], [around]) == [outer]  # the hole goes round the island (#4313)
    assert filled_rings([outer, island], [hole]) == [outer, island]  # a plain hole: the island fills again
    assert filled_rings([outer, island], []) == [outer]  # a ring inside a ring adds nothing
    assert filled_rings([outer, square(20.0, 30.0)], [hole]) == [outer, square(20.0, 30.0)]
    assert filled_rings([outer, outer], []) == [outer]  # a ring drawn twice keeps one copy
    assert filled_rings([[[0.0, 0.0], [1.0, 1.0], [2.0, 2.0]]], []) == [[[0.0, 0.0], [1.0, 1.0], [2.0, 2.0]]]


def test_a_mask_with_an_island_in_a_hole_fills_back_as_ultralytics_reads_it():
    """#4360: the one line of the object fills the ring and the island and leaves the hole empty."""
    size = 64
    mask = np.zeros((size, size), bool)
    mask[8:56, 8:56], mask[20:44, 20:44], mask[28:36, 28:36] = True, False, True
    polygons, holes = mask_rings(mask)
    filled = ultralytics_fill(merge_shape(polygons, holes), size)
    assert filled[28:36, 28:36].all()  # the island
    assert filled[9:55, 9:19].all() and filled[45:55, 9:55].all()  # the ring
    # the hole around the island, but the one-pixel line fillPoly draws along the bridge from its corner
    assert not filled[21:27, 29:43].any() and not filled[37:43, 21:43].any()
    assert not filled[29:43, 21:27].any() and not filled[21:43, 37:43].any()


def test_clip_ring_cuts_the_shape_at_the_side_instead_of_moving_its_points():
    """#3839: a triangle half outside the unit square keeps only its inside part."""
    triangle = [[0.5, 0.5], [1.5, 0.5], [1.5, 1.0]]  # the issue's triangle after a center crop
    clipped = clip_ring(triangle, (0.0, 0.0, 1.0, 1.0))
    assert abs(signed_area([list(p) for p in clipped])) == pytest.approx(0.0625)
    assert all(0.0 <= v <= 1.0 for p in clipped for v in p)
    assert clip_ring([[2.0, 2.0, 1.0], [3.0, 2.0, 1.0], [3.0, 3.0, 1.0]], (0.0, 0.0, 1.0, 1.0)) == []
