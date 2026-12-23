"""Outlines of mask regions along the pixel edges."""

import numpy

from activelabel.labels.outlines import pixel_edge_outlines


def test_each_region_is_outlined_on_the_corners_of_its_pixels():
    mask = numpy.zeros((4, 6), dtype=bool)
    mask[1:3, 1:3] = True
    mask[0, 5] = True
    outlines = sorted(o.reshape(-1, 2).tolist() for o in pixel_edge_outlines(mask))
    assert outlines == [[[1, 1], [1, 3], [3, 3], [3, 1]], [[5, 0], [5, 1], [6, 1], [6, 0]]]
