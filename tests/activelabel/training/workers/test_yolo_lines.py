"""The lines of an Ultralytics label file (``yolo_lines.py``), shared by the export and the worker."""

import pytest

from activelabel.training.workers.yolo_lines import label_lines, object_extent


def test_object_extent_and_label_lines():
    assert object_extent({"bbox": [0.1, 0.2, 0.3, 0.4]}) == pytest.approx([0.1, 0.2, 0.4, 0.6])
    assert object_extent({"polygons": [[[0.1, 0.2], [0.5, 0.2], [0.5, 0.9]]]}) == [
        0.1,
        0.2,
        0.5,
        0.9,
    ]
    assert object_extent({"keypoints": [[0.2, 0.2, 2], [0.8, 0.9, 0], [0.4, 0.6, 1]]}) == [
        0.2,
        0.2,
        0.4,
        0.6,
    ]
    assert object_extent({}) is None and object_extent({"keypoints": [[0.5, 0.5, 0]]}) is None
    box = {"label": 1, "bbox": [0.1, 0.2, 0.4, 0.6]}
    assert label_lines([box], "detection", 0) == ["1 0.300000 0.500000 0.400000 0.600000"]
    poly = {"label": 0, "polygons": [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]], [[0, 0], [1, 1]]]}
    assert label_lines([poly], "instance", 0) == ["0 0.100000 0.100000 0.500000 0.100000 0.500000 0.500000"]
    # #880: an object in two parts is one line (one instance), its rings joined at their closest points
    two = {
        "label": 1,
        "polygons": [[[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]], [[0.5, 0.5], [0.6, 0.5], [0.6, 0.6]]],
    }
    (line,) = label_lines([two], "instance", 0)
    assert line == (
        "1 0.100000 0.100000 0.200000 0.100000 0.200000 0.200000 0.500000 0.500000 0.600000 0.500000"
        " 0.600000 0.600000 0.500000 0.500000 0.200000 0.200000"
    )
    pose = {"label": 0, "bbox": [0.1, 0.1, 0.4, 0.4], "keypoints": [[0.2, 0.2, 2], [0.3, 0.4, 1]]}
    assert label_lines([pose], "keypoints", 2) == [
        "0 0.300000 0.300000 0.400000 0.400000 0.200000 0.200000 2 0.300000 0.400000 1"
    ]
    assert label_lines([pose], "keypoints", 3) == []  # a pose with another number of points is left out
    assert label_lines([{"label": 0, "bbox": [0.1, 0.1, 0, 0.4]}, {"label": 0}], "detection", 0) == []


def test_a_hole_is_kept_as_an_empty_part_of_the_one_line():
    """#2385: the outer ring and the hole joined by a bridge, as the training reads it."""
    obj = {
        "label": 0,
        "polygons": [[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        "holes": [[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
    }
    (line,) = label_lines([obj], "instance", 0)
    assert len(line.split()) == 1 + 2 * 10  # 4 + 4 points and the two ends of the bridge


def test_keypoints_are_kept_inside_the_image():
    pose = {"label": 0, "bbox": [0.1, 0.1, 0.4, 0.4], "keypoints": [[-0.2, 1.3, 2]]}
    line = "0 0.300000 0.300000 0.400000 0.400000 0.000000 1.000000 2"
    assert label_lines([pose], "keypoints", 1) == [line]
