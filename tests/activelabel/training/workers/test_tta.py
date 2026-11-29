"""Test-time augmentation (#325): the flip-back math and the merging of the two views."""

import numpy as np
import pytest
from worker_loader import load_worker

try:  # torch lives only in the worker environment; the module is skipped without it
    import torch
except ImportError:
    torch = None


@pytest.fixture(scope="module")
def tta():
    return load_worker("tta")


def test_flip_order_swaps_each_pair_and_ignores_points_past_the_count(tta):
    assert tta.flip_order(5, [[0, 1], [3, 4]]) == [1, 0, 2, 4, 3]
    assert tta.flip_order(3, [[1, 7]]) == [0, 1, 2]
    assert tta.flip_order(2, []) == [0, 1] and tta.flip_order(2, None) == [0, 1]


def test_a_box_flipped_twice_is_the_same_box(tta):
    boxes = [[10.0, 5.0, 30.0, 25.0], [0.0, 0.0, 100.0, 50.0]]
    once = tta.mirror_boxes(boxes, 100)
    assert once == [[70.0, 5.0, 90.0, 25.0], [0.0, 0.0, 100.0, 50.0]]
    assert tta.mirror_boxes(once, 100) == boxes


def test_keypoints_come_back_mirrored_and_in_the_place_of_their_twin(tta):
    # a left eye at x=20 on the flipped photo is the right eye at x=80 on the photo
    points = [[[20.0, 10.0, 2.0], [60.0, 10.0, 1.0], [50.0, 40.0, 2.0]]]
    back = tta.mirror_points(points, 100, tta.flip_order(3, [[0, 1]]))
    assert back == [[[40.0, 10.0, 1.0], [80.0, 10.0, 2.0], [50.0, 40.0, 2.0]]]


def test_detections_without_the_pairs_cannot_flip_keypoints(tta):
    found = {
        "boxes": [[0, 0, 1, 1]],
        "labels": [1],
        "scores": [0.9],
        "keypoints": [[[0, 0, 1]]],
        "masks": None,
    }
    with pytest.raises(ValueError, match="left/right"):
        tta.mirror_detections(found, 10, None)
    plain = {**found, "keypoints": None, "masks": [np.array([[True, False, False]])]}
    back = tta.mirror_detections(plain, 3, None)
    assert back["boxes"] == [[2.0, 0.0, 3.0, 1.0]] and back["keypoints"] is None
    assert back["masks"][0].tolist() == [[False, False, True]]


def _view(boxes, scores, labels=None, points=None, masks=None):
    return {
        "boxes": boxes,
        "labels": labels or [1] * len(boxes),
        "scores": scores,
        "keypoints": points,
        "masks": masks,
    }


def test_fusion_of_the_same_box_in_both_views_keeps_it(tta):
    box = [10.0, 10.0, 50.0, 40.0]
    fused = tta.fuse_detections([_view([box], [0.8]), _view([box], [0.8])], 0.5)
    assert fused["boxes"] == [pytest.approx(box)] and fused["scores"] == [pytest.approx(0.8)]
    assert fused["labels"] == [1] and fused["keypoints"] is None and fused["masks"] is None


def test_fusion_weighs_the_corners_by_the_scores_and_halves_a_box_one_view_missed(tta):
    plain = _view([[0.0, 0.0, 10.0, 10.0], [50.0, 50.0, 60.0, 60.0]], [0.9, 0.6])
    flipped = _view([[1.0, 0.0, 11.0, 10.0]], [0.3])
    fused = tta.fuse_detections([plain, flipped], 0.5)
    assert fused["boxes"][0] == pytest.approx([0.25, 0.0, 10.25, 10.0])  # 0.75 * plain + 0.25 * flipped
    assert fused["scores"] == pytest.approx([0.6, 0.3])  # (0.9 + 0.3) / 2; only one view found the second


def test_fusion_keeps_classes_apart(tta):
    box = [0.0, 0.0, 10.0, 10.0]
    fused = tta.fuse_detections([_view([box], [0.8], [1]), _view([box], [0.8], [2])], 0.5)
    assert sorted(fused["labels"]) == [1, 2] and fused["scores"] == pytest.approx([0.4, 0.4])


def test_fusion_averages_keypoints_and_votes_the_masks(tta):
    box = [0.0, 0.0, 10.0, 10.0]
    a = _view([box], [0.6], points=[[[2.0, 2.0, 0.0]]], masks=[np.array([[True, True], [False, False]])])
    b = _view([box], [0.2], points=[[[6.0, 2.0, 2.0]]], masks=[np.array([[False, True], [True, False]])])
    fused = tta.fuse_detections([a, b], 0.5)
    assert fused["keypoints"][0] == [pytest.approx([3.0, 2.0, 2.0])]  # weights 0.75 / 0.25, best visibility
    assert fused["masks"][0].tolist() == [[True, True], [False, False]]


def test_mean_scores_average_probabilities_and_logits(tta):
    out = tta.mean_scores({"probabilities": [0.2, 0.8], "logits": [0, 2]}, {"probabilities": [0.6, 0.4]})
    assert out == {"probabilities": pytest.approx([0.4, 0.6])}
    both = tta.mean_scores(
        {"probabilities": [1, 0], "logits": [2, 0]}, {"probabilities": [0, 1], "logits": [0, 2]}
    )
    assert both["logits"] == pytest.approx([1, 1])


def test_mean_maps_flip_the_second_map_back(tta):
    plain = torch.tensor([[[[1.0, 2.0, 3.0]]]])
    flipped = torch.tensor([[[[3.0, 2.0, 1.0]]]])  # the same answer, seen in the mirror
    assert torch.equal(tta.mean_maps(plain, flipped), plain)
