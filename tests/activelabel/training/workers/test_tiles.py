"""Tiles of large photos (#331): the grid, the shift back to the photo, the merge and the masks.

``tiles.py`` needs numpy only, so these tests run in the app environment too.
"""

import numpy as np
import pytest

from activelabel.training.workers import tiles


def _covered(width, height, grid):
    seen = np.zeros((height, width), dtype=int)
    for x0, y0, x1, y1 in grid:
        seen[y0:y1, x0:x1] += 1
    return seen


@pytest.mark.parametrize(
    ("width", "height", "size", "overlap"),
    [(1000, 700, 256, 0.2), (640, 640, 640, 0.2), (1001, 333, 100, 0.0), (5000, 300, 512, 0.5)],
)
def test_the_grid_covers_every_pixel_with_whole_tiles_inside_the_photo(width, height, size, overlap):
    grid = tiles.tile_grid(width, height, size, overlap)
    assert (_covered(width, height, grid) >= 1).all()
    for x0, y0, x1, y1 in grid:
        assert 0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height
        assert x1 - x0 == min(size, width) and y1 - y0 == min(size, height)


def test_the_last_tile_of_a_row_is_moved_back_to_end_on_the_edge():
    assert tiles._starts(1000, 400, 0.2) == [0, 320, 600]
    assert tiles._starts(720, 400, 0.2) == [0, 320]
    assert tiles._starts(400, 400, 0.2) == [0] and tiles._starts(100, 400, 0.2) == [0]
    grid = tiles.tile_grid(1000, 300, 400, 0.2)
    assert grid == [(0, 0, 400, 300), (320, 0, 720, 300), (600, 0, 1000, 300)]


def test_neighbour_tiles_overlap_by_the_share_asked():
    grid = tiles.tile_grid(2000, 100, 500, 0.25)
    assert grid[1][0] - grid[0][0] == 375  # 500 * (1 - 0.25)
    assert grid[0][2] - grid[1][0] == 125


def test_a_box_is_cut_only_by_the_inner_sides_of_its_tile():
    tile = (100, 0, 300, 200)  # its left side is inside the photo, its top and bottom are the photo's
    assert tiles.is_cut([100.0, 50.0, 150.0, 80.0], tile, 1000, 200)  # on the left side
    assert tiles.is_cut([250.0, 50.0, 299.0, 80.0], tile, 1000, 200)  # on the right side
    assert not tiles.is_cut([150.0, 0.0, 200.0, 200.0], tile, 1000, 200)  # top and bottom: the photo's edges
    assert not tiles.is_cut([0.0, 0.0, 50.0, 50.0], (0, 0, 200, 200), 200, 200)


def test_detections_of_a_tile_are_shifted_back_to_the_photo():
    found = {
        "boxes": [[10.0, 20.0, 30.0, 40.0], [0.0, 0.0, 5.0, 5.0]],
        "labels": [1, 2],
        "scores": [0.9, 0.05],
        "masks": [np.ones((2, 2), bool), np.ones((2, 2), bool)],
    }
    out = tiles.shift_detections(found, (100, 50, 300, 250), 1000, 1000, floor=0.1)
    assert out["boxes"] == [[110.0, 70.0, 130.0, 90.0]]  # the weak one is below the floor
    assert out["labels"] == [1] and out["scores"] == [0.9] and out["cut"] == [False]
    assert len(out["masks"]) == 1 and out["masks"][0][0][1] == (100, 50, 300, 250)
    plain = tiles.shift_detections({**found, "masks": None}, (0, 0, 10, 10), 10, 10)
    assert plain["masks"] is None and len(plain["boxes"]) == 2


def _view(boxes, labels, scores, cut, masks=None):
    return {"boxes": boxes, "labels": labels, "scores": scores, "cut": cut, "masks": masks}


def test_a_box_on_the_border_of_two_tiles_is_not_duplicated():
    """The acceptance test of #331: the piece the left tile cut joins the box the right tile saw whole."""
    left, right = (0, 0, 400, 400), (320, 0, 720, 400)
    obj = [380.0, 100.0, 440.0, 160.0]  # crosses x=400 (the left tile's right side)
    piece = tiles.shift_detections(
        {"boxes": [[380.0, 100.0, 400.0, 160.0]], "labels": [1], "scores": [0.95]}, left, 720, 400
    )
    whole = tiles.shift_detections(
        {"boxes": [[obj[0] - 320, 100.0, obj[2] - 320, 160.0]], "labels": [1], "scores": [0.7]},
        right,
        720,
        400,
    )
    assert piece["cut"] == [True] and whole["cut"] == [False]
    merged = tiles.merge([piece, whole], 0.5)
    assert merged["boxes"] == [obj] and merged["scores"] == [0.7] and merged["labels"] == [1]
    # by IoU alone the piece (a third of the box) would have stayed as a second object
    assert tiles.overlap(piece["boxes"][0], obj, False) < 0.5


def test_the_same_object_seen_whole_by_two_tiles_is_kept_once_with_the_best_score():
    a = _view([[100.0, 100.0, 120.0, 120.0]], [1], [0.6], [False])
    b = _view([[101.0, 100.0, 121.0, 120.0]], [1], [0.8], [False])
    merged = tiles.merge([a, b], 0.5)
    assert merged["boxes"] == [[101.0, 100.0, 121.0, 120.0]] and merged["scores"] == [0.8]


def test_the_merge_is_class_aware_unless_across_classes_is_asked():
    a = _view([[0.0, 0.0, 10.0, 10.0]], [1], [0.9], [False])
    b = _view([[0.0, 0.0, 10.0, 10.0]], [2], [0.8], [False])
    assert tiles.merge([a, b], 0.5)["labels"] == [1, 2]
    assert tiles.merge([a, b], 0.5, agnostic=True)["labels"] == [1]


def test_two_pieces_of_an_object_no_tile_saw_whole_become_their_union():
    a = _view([[300.0, 10.0, 400.0, 50.0]], [1], [0.9], [True])
    b = _view([[320.0, 12.0, 480.0, 48.0]], [1], [0.6], [True])
    merged = tiles.merge([a, b], 0.5)
    assert merged["boxes"] == [[300.0, 10.0, 480.0, 50.0]] and merged["scores"] == [0.9]


def test_two_objects_cut_by_the_same_side_of_one_tile_are_both_kept():
    """#3838: inside one tile the boxes are compared by IoU, so the smaller object is not swallowed."""
    tile = (0, 0, 640, 640)
    view = tiles.shift_detections(
        {
            "boxes": [[400.0, 100.0, 640.0, 500.0], [500.0, 200.0, 640.0, 260.0]],
            "labels": [1, 1],
            "scores": [0.9, 0.8],
        },
        tile,
        1280,
        640,
    )
    assert view["cut"] == [True, True]
    merged = tiles.merge([view], 0.5)
    assert merged["boxes"] == [[400.0, 100.0, 640.0, 500.0], [500.0, 200.0, 640.0, 260.0]]
    assert merged["scores"] == [0.9, 0.8]


def test_a_duplicate_cut_box_of_the_same_tile_is_dropped_not_joined():
    view = _view([[300.0, 10.0, 400.0, 50.0], [302.0, 10.0, 400.0, 52.0]], [1, 1], [0.9, 0.6], [True, True])
    merged = tiles.merge([view], 0.5)
    assert merged["boxes"] == [[300.0, 10.0, 400.0, 50.0]] and merged["scores"] == [0.9]


def test_the_whole_photo_pass_keeps_a_large_object_the_tiles_cut():
    photo = tiles.whole_photo(
        {"boxes": [[50.0, 50.0, 700.0, 350.0]], "labels": [1], "scores": [0.5]}, 720, 400
    )
    assert photo["cut"] == [False]
    pieces = [_view([[50.0, 50.0, 400.0, 350.0]], [1], [0.9], [True])]
    merged = tiles.merge([*pieces, photo], 0.5)
    assert merged["boxes"] == [[50.0, 50.0, 700.0, 350.0]]


def test_whole_boxes_come_first_then_the_pieces_left():
    merged = tiles.merge(
        [_view([[0.0, 0.0, 10.0, 10.0], [50.0, 50.0, 60.0, 60.0]], [1, 1], [0.9, 0.4], [True, False])], 0.5
    )
    assert merged["boxes"] == [[50.0, 50.0, 60.0, 60.0], [0.0, 0.0, 10.0, 10.0]]
    assert tiles.merge([], 0.5) == {"boxes": [], "labels": [], "scores": [], "keypoints": None, "masks": None}


def test_overlap_of_empty_boxes_is_zero():
    assert tiles.overlap([0.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0], True) == 0.0
    assert tiles.overlap([0.0, 0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0], False) == 0.0


def test_a_mask_is_pasted_in_its_place_on_the_photo():
    piece = np.zeros((4, 6), bool)
    piece[1:3, 2:4] = True  # tile pixels x 2..3, y 1..2
    out = tiles.paste([(piece, (10, 5, 16, 9))], 20, 12)
    assert out.shape == (12, 20)
    assert set(zip(*np.nonzero(out), strict=True)) == {(6, 12), (6, 13), (7, 12), (7, 13)}


def test_the_pieces_of_one_object_are_joined_and_subsampled_like_the_photo():
    big = tiles.MAX_MASK_SIDE * 2  # a photo whose masks are subsampled by 2, from tiles of full resolution
    left = np.zeros((10, 10), bool)
    left[:, 8:] = True
    right = np.zeros((10, 10), bool)
    right[:, :2] = True
    out = tiles.paste(
        [(left, (0, 0, 10, 10)), (right, (10, 0, 20, 10)), (np.zeros(0), (0, 0, 1, 1))], big, 10
    )
    assert out.shape == (5, tiles.MAX_MASK_SIDE)
    assert np.flatnonzero(out[0]).tolist() == [4, 5]  # photo pixels 8 and 10 (8..11 are inside)
    assert out[:, 4:6].all()


def test_mask_step_brings_the_longer_side_to_the_limit():
    assert tiles.mask_step(10, 10) == 1
    assert tiles.mask_step(tiles.MAX_MASK_SIDE * 3, 5) == 3
