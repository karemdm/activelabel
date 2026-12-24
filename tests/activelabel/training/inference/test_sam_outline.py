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
