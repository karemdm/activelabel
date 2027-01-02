"""Pixel masks and run-lengths of objects with holes."""

import numpy

from activelabel.exporting.masks import (
    coco_rle,
    cvat_mask_fits,
    cvat_mask_points,
    cvat_mask_rings,
    label_mask,
    run_lengths,
)
from activelabel.labels.model import Label
from activelabel.training.workers.rings import merge_shape


def test_run_lengths_start_with_the_false_run():
    assert run_lengths(numpy.array([0, 0, 1, 1, 1, 0], dtype=bool)) == [2, 3, 1]
    assert run_lengths(numpy.array([1, 0], dtype=bool)) == [0, 1, 1]
    assert run_lengths(numpy.array([], dtype=bool)) == []


def test_the_mask_of_a_label_takes_its_holes_out_on_the_whole_image():
    square = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
    hole = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]
    mask = label_mask(Label("a", polygons=[square], holes=[hole]), 10, 5)
    assert mask.shape == (5, 10) and mask.sum() == 6 * 3 - 2 * 1
    assert not mask[2, 4:6].any() and mask[1, 4:6].all()


def test_coco_runs_go_column_by_column():
    mask = numpy.array([[0, 1], [0, 1], [1, 0]], dtype=bool)
    assert coco_rle(mask) == {"counts": [2, 3, 1], "size": [3, 2]}


DIAMOND = [[0.5, 0.1], [0.9, 0.5], [0.5, 0.9], [0.1, 0.5]]
SQUARE_HOLE = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]


def test_a_cvat_mask_holds_the_runs_of_its_tight_box_row_by_row():
    label = Label("a", polygons=[[[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]], holes=[SQUARE_HOLE])
    points = cvat_mask_points(label, 10, 10)
    assert points[-4:] == [2, 2, 7, 7]  # left, top, right, bottom: the last pixel included
    assert points[:-4] == [0, 6 + 6 + 2, 2, 2 + 2, 2, 2 + 6 + 6]
    assert (
        cvat_mask_fits(points)
        and cvat_mask_points(Label("a", polygons=[[[0, 0], [0, 0], [0, 0]]]), 9, 9) is None
    )


def test_a_cvat_mask_comes_back_as_rings_and_holes_with_the_same_pixels():
    label = Label("a", polygons=[DIAMOND], holes=[SQUARE_HOLE])
    polygons, holes = cvat_mask_rings(cvat_mask_points(label, 40, 30), 40, 30)
    assert len(polygons) == 1 and len(holes) == 1
    again = Label("a", polygons=polygons, holes=holes)
    assert (label_mask(again, 40, 30) == label_mask(label, 40, 30)).all()


def test_masks_that_do_not_fill_their_box_or_have_no_pixel_are_refused():
    assert not cvat_mask_fits([0, 0, 5, 3, 7, 10, 10, 20, 12])  # 15 runs for a box of 33 pixels
    assert not cvat_mask_fits([4, 0, 0, 1, 1])  # no pixel
    assert not cvat_mask_fits([1, 2, 3])
    assert cvat_mask_rings([4, 0, 0, 1, 1], 5, 5) == ([], [])


def _square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``(a, a)`` to ``(b, b)``."""
    return [[a, a], [b, a], [b, b], [a, b]]


def test_an_island_in_a_hole_fills_the_same_pixels_in_the_cvat_mask_the_coco_mask_and_the_yolo_ring():
    """#4488: an island painted with the Brush in a hole reaches every output, as in YOLO-seg."""
    outer, hole, island = (_square(a / 20, b / 20) for a, b in ((2, 18), (6, 14), (8, 12)))
    label = Label("cat", polygons=[outer, island], holes=[hole])
    expected = numpy.zeros((20, 20), dtype=bool)
    expected[2:18, 2:18] = True
    expected[6:14, 6:14] = False
    expected[8:12, 8:12] = True
    assert (label_mask(label, 20, 20) == expected).all()
    polygons, holes = cvat_mask_rings(cvat_mask_points(label, 20, 20), 20, 20)
    assert (label_mask(Label("cat", polygons=polygons, holes=holes), 20, 20) == expected).all()
    yolo = label_mask(Label("cat", polygons=[merge_shape(label.polygons, label.holes)]), 20, 20)
    assert (yolo == expected).all()
