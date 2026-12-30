"""Rings of an object in several parts joined into one (``training/workers/rings.py``, #880)."""

import numpy as np
import pytest
from worker_loader import load_worker

from activelabel.training.workers.rings import (
    clip_ring,
    closest_points,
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


def test_clip_ring_cuts_the_shape_at_the_side_instead_of_moving_its_points():
    """#3839: a triangle half outside the unit square keeps only its inside part."""
    triangle = [[0.5, 0.5], [1.5, 0.5], [1.5, 1.0]]  # the issue's triangle after a center crop
    clipped = clip_ring(triangle, (0.0, 0.0, 1.0, 1.0))
    assert abs(signed_area([list(p) for p in clipped])) == pytest.approx(0.0625)
    assert all(0.0 <= v <= 1.0 for p in clipped for v in p)
    assert clip_ring([[2.0, 2.0, 1.0], [3.0, 2.0, 1.0], [3.0, 3.0, 1.0]], (0.0, 0.0, 1.0, 1.0)) == []
