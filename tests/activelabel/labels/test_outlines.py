"""Outlines of mask regions along the pixel edges."""

import cv2
import numpy

from activelabel.datasets.pixel_stats import fill_window
from activelabel.labels.outlines import bridged, mask_rings, pixel_edge_outlines


def test_each_region_is_outlined_on_the_corners_of_its_pixels():
    mask = numpy.zeros((4, 6), dtype=bool)
    mask[1:3, 1:3] = True
    mask[0, 5] = True
    outlines = sorted(o.reshape(-1, 2).tolist() for o in pixel_edge_outlines(mask))
    assert outlines == [[[1, 1], [1, 3], [3, 3], [3, 1]], [[5, 0], [5, 1], [6, 1], [6, 0]]]


def test_only_empty_regions_away_from_the_border_are_holes():
    mask = numpy.ones((5, 6), dtype=bool)
    mask[2, 2] = False  # a hole
    mask[0, 5] = False  # a notch on the border, not a hole
    polygons, holes = mask_rings(mask)
    assert len(polygons) == 1 and holes == [[[0.333333, 0.4], [0.333333, 0.6], [0.5, 0.6], [0.5, 0.4]]]


def _filled(mask):
    """The mask rebuilt from its rings and holes."""
    height, width = mask.shape
    polygons, holes = mask_rings(mask)
    x0, y0, window = fill_window(polygons, width, height, holes)
    full = numpy.zeros_like(mask)
    full[y0 : y0 + window.shape[0], x0 : x0 + window.shape[1]] = window
    return full


def test_an_island_inside_a_hole_comes_back_when_the_rings_are_filled():
    mask = numpy.zeros((20, 20), dtype=bool)
    mask[2:18, 2:18] = True
    mask[5:15, 5:15] = False
    mask[9:11, 9:11] = True
    polygons, holes = mask_rings(mask)
    assert len(polygons) == 2 and len(holes) == 1
    assert (_filled(mask) == mask).all()


def test_nested_islands_and_holes_come_back_pixel_for_pixel():
    mask = numpy.zeros((30, 30), dtype=bool)
    mask[1:29, 1:29] = True
    mask[3:27, 3:27] = False
    mask[5:25, 5:25] = True
    mask[8:22, 8:22] = False
    mask[11:19, 11:19] = True
    mask[14:16, 14:16] = False
    mask[4, 20:23] = True  # a second island touching no other
    assert (_filled(mask) == mask).all()


def test_random_masks_come_back_pixel_for_pixel():
    for seed in range(40):
        rng = numpy.random.default_rng(seed)
        mask = rng.random((16, 16)) < rng.uniform(0.3, 0.7)
        assert (_filled(mask) == mask).all(), seed


def test_regions_inside_holes_are_outlined_only_when_asked():
    mask = numpy.zeros((9, 9), dtype=bool)
    mask[1:8, 1:8] = True
    mask[2:7, 2:7] = False
    mask[4, 4] = True
    assert len(pixel_edge_outlines(mask)) == 1
    assert len(pixel_edge_outlines(mask, nested=True)) == 2


def test_the_inner_ring_is_wound_against_the_outer_one_so_non_zero_fill_cuts_it_too():
    outer = numpy.array([[0, 0], [0, 10], [10, 10], [10, 0]])
    joined = bridged(outer, numpy.array([[4, 4], [4, 6], [6, 6], [6, 4]]))
    assert len(joined) == 10 and joined[0].tolist() == [0, 0]
    assert cv2.contourArea(joined.astype(numpy.float32)) == 100 - 4  # wound the same way it would add 4
