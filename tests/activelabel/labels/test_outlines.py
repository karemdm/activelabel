"""Outlines of mask regions along the pixel edges."""

import numpy

from activelabel.datasets.pixel_stats import fill_window
from activelabel.labels.geometry_checks import ring_crosses
from activelabel.labels.outlines import mask_rings, pixel_edge_outlines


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
    assert holes == [[[0.25, 0.25], [0.25, 0.75], [0.75, 0.75], [0.75, 0.25]]]  # #4513: a plain hole
    assert not any(ring_crosses(ring) for ring in [*polygons, *holes])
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
    polygons, holes = mask_rings(mask)
    assert (len(polygons), len(holes)) == (3, 3)
    assert not any(ring_crosses(ring) for ring in [*polygons, *holes])
    assert (_filled(mask) == mask).all()


def test_random_masks_come_back_pixel_for_pixel():
    for seed in range(40):
        rng = numpy.random.default_rng(seed)
        mask = rng.random((16, 16)) < rng.uniform(0.3, 0.7)
        assert (_filled(mask) == mask).all(), seed


def test_a_pixel_meeting_its_region_at_a_corner_is_a_ring_of_its_own():
    """#4513: regions are 4-connected, so no ring touches itself and the plain hole holds the pixel."""
    mask = numpy.zeros((8, 8), dtype=bool)
    mask[1:7, 1:7] = True
    mask[2:6, 2:6] = False
    mask[2, 2] = True  # a notch of the ring into the hole
    mask[3, 3] = True  # an island touching the notch at a corner only
    polygons, holes = mask_rings(mask)
    assert len(polygons) == 2 and len(holes) == 1
    assert not any(ring_crosses(ring) for ring in [*polygons, *holes])
    assert (_filled(mask) == mask).all()
