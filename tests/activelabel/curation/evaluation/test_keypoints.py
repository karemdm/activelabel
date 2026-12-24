"""Tests of the keypoints evaluation (#960), on synthetic poses."""

import pytest

from activelabel.curation.evaluation import keypoints as kp
from activelabel.labels.model import Label

BOX = [0.1, 0.1, 0.4, 0.4]
POSE = [[0.2, 0.2, 2], [0.3, 0.2, 2], [0.25, 0.3, 2]]
FAR_POSE = [[0.7, 0.7, 2], [0.8, 0.7, 2], [0.75, 0.8, 2]]


def pose(points, score=None, name="person", box=BOX):
    return Label(name, bbox=box, keypoints=points, score=score)


def shifted(points, dx):
    return [[x + dx, y, v] for x, y, v in points]


def test_poses_keeps_objects_with_a_labelled_point():
    hidden = [[0.2, 0.2, 0], [0.3, 0.2, 0]]
    assert kp.poses([pose(POSE), pose(hidden), Label("person", bbox=BOX)]) == [pose(POSE)]


def test_an_exact_pose_scores_one_and_a_missed_one_zero():
    assert kp.pose_oks([pose(POSE, 0.9)], [pose(POSE)]) == [pytest.approx(1.0)]
    assert kp.pose_oks([], [pose(POSE), pose(FAR_POSE)]) == [0.0, 0.0]
    assert kp.pose_oks([pose(POSE)], []) == []


def test_the_most_confident_pose_is_paired_first_and_each_once():
    far_box = [0.6, 0.6, 0.3, 0.3]
    truth = [pose(POSE), pose(FAR_POSE, box=far_box)]
    predicted = [pose(shifted(POSE, 0.02), 0.5), pose(POSE, 0.9)]
    out = kp.pose_oks(predicted, truth)
    assert out[0] == pytest.approx(1.0) and out[1] == pytest.approx(0.0, abs=1e-6)


def test_evaluate_poses_scores_images_and_counts_the_found_poses():
    truth = {"a": [pose(POSE)], "b": [pose(POSE), pose(FAR_POSE)], "c": [], "d": [Label("cat", bbox=BOX)]}
    predictions = {"a": [pose(POSE, 0.9)], "b": [pose(shifted(POSE, 0.3), 0.9)]}
    scores, metrics = kp.evaluate_poses(truth, predictions)
    assert set(scores) == {"a", "b"} and scores["a"] == pytest.approx(1.0) and scores["b"] < 0.1
    assert metrics["poses"] == 3 and metrics["found"] == pytest.approx(1 / 3, abs=1e-6)
    assert kp.evaluate_poses({}, {})[1] == {"oks": None, "found": None, "poses": 0}


def test_worst_lists_the_lowest_mean_oks_first_and_leaves_found_images_out():
    assert kp.worst({"a": 1.0, "b": 0.2, "c": 0.7, "d": 0.2}, 2) == ["b", "d"]
    assert kp.worst({"a": 0.77, "b": 0.5, "c": 0.49, "d": 0.1}, 5) == ["d", "c"]  # OKS 0.5 or more: found
