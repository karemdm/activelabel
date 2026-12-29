import numpy as np
import pytest

from activelabel.training.inference import sam_outline
from activelabel.training.workers.predict_labels import encode_mask


def test_each_separate_part_is_one_object_with_its_holes():
    mask = np.zeros((100, 100), dtype=bool)
    mask[10:60, 10:60] = True
    mask[30:40, 30:40] = False  # a hole
    mask[70:90, 70:90] = True  # a second part
    mask[0, 99] = True  # a speck
    objects = sam_outline.mask_objects(mask, simplify=0)
    assert [o["area"] for o in objects] == [0.24, 0.04]
    big, small = objects
    assert big["polygons"] == [[[0.1, 0.1], [0.1, 0.6], [0.6, 0.6], [0.6, 0.1]]]
    assert big["holes"] == [[[0.3, 0.3], [0.3, 0.4], [0.4, 0.4], [0.4, 0.3]]]
    assert small["holes"] == [] and small["bbox"] == [0.7, 0.7, 0.2, 0.2]


def test_simplifying_keeps_fewer_points():
    ys, xs = np.mgrid[0:200, 0:200]
    disc = (xs - 100) ** 2 + (ys - 100) ** 2 <= 70**2
    exact = sam_outline.mask_objects(disc, simplify=0)[0]["polygons"][0]
    simple = sam_outline.mask_objects(disc, simplify=0.01)[0]["polygons"][0]
    assert 3 <= len(simple) < len(exact)


def test_a_run_length_mask_gives_the_same_objects():
    mask = np.zeros((20, 30), dtype=bool)
    mask[5:15, 5:20] = True
    assert sam_outline.rle_objects(encode_mask(mask), 0) == sam_outline.mask_objects(mask, 0)
    assert sam_outline.rle_objects(encode_mask(np.zeros((4, 4), dtype=bool))) == []


@pytest.mark.parametrize(
    "bad",
    [
        {},
        {"size": [2, 2]},
        {"size": [2, 2], "counts": [1, 1]},
        {"size": [0, 5], "counts": []},
        {"size": [100000, 100000], "counts": [1]},
    ],
)
def test_anything_else_is_refused(bad):
    with pytest.raises(ValueError):
        sam_outline.rle_objects(bad)


def test_a_hole_takes_the_tolerance_of_its_outline():
    ys, xs = np.mgrid[0:400, 0:400]
    mask = (xs - 200) ** 2 + (ys - 200) ** 2 <= 180**2
    mask[(xs - 200) ** 2 + (ys - 200) ** 2 <= 6**2] = False  # a small round hole: dozens of pixel corners
    big = sam_outline.mask_objects(mask)[0]
    traced = sam_outline.mask_objects(mask, simplify=0)[0]
    assert len(traced["holes"][0]) > 20
    assert all(len(hole) <= 6 for hole in big["holes"])  # few vertices, or none at all (#3695)


def test_a_small_part_keeps_few_vertices():
    ys, xs = np.mgrid[0:500, 0:500]
    mask = (xs - 250) ** 2 + (ys - 250) ** 2 <= 9**2  # a share of its perimeter is under a pixel
    ring = sam_outline.mask_objects(mask)[0]["polygons"][0]
    assert 3 <= len(ring) <= 12
    assert sam_outline.tolerance_of(np.zeros((4, 1, 2), np.float32), 0) == 0
