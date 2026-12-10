"""Median image and object sizes of a version, for the size suggestions of training (#977)."""

import pytest

from activelabel.datasets.size_stats import object_side, size_stats


def test_object_side_of_a_box_and_of_the_outline_of_polygons():
    assert object_side({"label": "a", "bbox": [0.1, 0.1, 0.5, 0.25]}, 200, 100) == 25
    ring = [[0.1, 0.1], [0.3, 0.1], [0.3, 0.6], [0.1, 0.6]]
    assert object_side({"label": "a", "polygons": [ring]}, 100, 100) == pytest.approx(20)
    assert object_side({"label": "cat"}, 100, 100) is None  # an image class has no shape


def test_small_photos_give_a_small_median_short_side():
    sizes = {f"i{n}": (32, 48) for n in range(5)}
    stats = size_stats(sizes, {i: [{"label": "cat"}] for i in sizes})
    assert stats == {"images": 5, "short_side": 32, "objects": 0, "object_px": None, "object_scale": None}


def test_tiny_objects_in_large_photos_have_a_tiny_scale():
    sizes = {"a": (4000, 3000), "b": (4000, 3000)}
    box = {"label": "bird", "bbox": [0.5, 0.5, 0.005, 0.01]}  # 20 x 30 pixels
    stats = size_stats(sizes, {"a": [box, box], "b": [box]})
    assert stats["objects"] == 3 and stats["object_px"] == 20 and stats["short_side"] == 3000
    assert stats["object_scale"] == pytest.approx(20 / 4000)  # at an input of 640: about 3 pixels


def test_images_without_a_known_size_are_left_out():
    stats = size_stats({"a": (0, 0)}, {"a": [], "gone": []})
    assert stats == {"images": 0, "short_side": None, "objects": 0, "object_px": None, "object_scale": None}
