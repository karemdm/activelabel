"""Pixel masks and run-lengths of objects with holes."""

import numpy

from activelabel.exporting.masks import coco_rle, label_mask, run_lengths
from activelabel.labels.model import Label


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
