"""The labels and signals of the pre-annotation worker (``predict_labels.py``): thresholds, masks, NMS."""

import math

import numpy as np
import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def module():
    return load_worker("predict_labels")


def test_clamp_keeps_a_score_between_zero_and_one(module):
    assert module._clamp(-1) == 0.0 and module._clamp(2) == 1.0 and module._clamp(0.3) == 0.3


def test_classification_labels_need_the_threshold(module):
    assert module.classification_labels([0.1, 0.7, 0.2], ["a", "b", "c"], 0.5, "m1") == [
        {"label": "b", "score": 0.7, "model": "m1"}
    ]
    assert module.classification_labels([0.4, 0.3, 0.3], ["a", "b", "c"], 0.5, "m1") == []


def test_encode_mask_run_lengths(module):
    mask = np.array([[True, True, False], [False, True, True]])
    assert module.encode_mask(mask) == {"size": [2, 3], "counts": [0, 2, 2, 2]}
    assert module.encode_mask(np.zeros((2, 2), dtype=bool)) == {"size": [2, 2], "counts": [4]}


BOXES = [[0, 0, 50, 50], [2, 2, 52, 52], [60, 60, 70, 70], [0, 0, 49, 49], [80, 80, 82, 82]]
LABELS = [1, 1, 1, 2, 1]
SCORES = [0.9, 0.8, 0.7, 0.85, 0.6]


def test_select_detections_applies_nms_per_class_by_default(module):
    picked = module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, {"nms_iou": 0.5})
    assert picked == [0, 3, 2, 4]  # box 1 overlaps box 0 (same class); box 3 is another class


def test_select_detections_can_apply_nms_across_classes(module):
    opts = {"nms_iou": 0.5, "class_agnostic_nms": True}
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, opts) == [0, 2, 4]


def test_select_detections_threshold_size_most_and_classes(module):
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.75) == [0, 3, 1]
    opts = {"min_size": 0.05}
    assert 4 not in module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, opts)
    opts = {"max_detections": 2}
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, opts) == [0, 3]
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", None], 0.5) == [0, 1, 2, 4]


def test_classification_margin_and_classes_not_chosen(module):
    assert module.classification_labels([0.5, 0.45, 0.05], ["a", "b", "c"], 0.4, "m1", margin=0.1) == []
    assert module.classification_labels([0.6, 0.3, 0.1], ["a", "b", "c"], 0.4, "m1", margin=0.1)
    # the best class was not chosen: no label, never the second best in its place
    assert module.classification_labels([0.7, 0.2, 0.1], ["", "b", "c"], 0.1, "m1") == []


def test_regression_labels_give_the_values_back_in_their_units(module):
    """#712: outputs are normalised targets; a value has no score, only the model."""
    out = module.regression_labels(
        [0.5, -1.0, 2.0], ["age", "", "h"], [30.0, 0.0, 1.0], [10.0, 1.0, 0.5], "m4"
    )
    assert out == [
        {"label": "age", "value": 35.0, "model": "m4"},  # 0.5 * 10 + 30
        {"label": "h", "value": 2.0, "model": "m4"},  # the empty name was not chosen
    ]
    assert module.regression_labels([float("nan")], ["age"], [0.0], [1.0], "m4") == []


def test_classification_signals_keep_the_two_best_and_the_normalised_entropy(module):
    out = module.classification_signals([0.2, 0.7, 0.1])
    entropy = -sum(p * math.log(p) for p in (0.7, 0.2, 0.1)) / math.log(3)
    assert out["p1"] == 0.7 and out["p2"] == 0.2
    assert out["entropy"] == pytest.approx(entropy, abs=1e-4) and 0.72 < out["entropy"] < 0.74


def test_classification_signals_of_a_certain_prediction_have_no_entropy(module):
    assert module.classification_signals([1.0, 0.0, 0.0]) == {"p1": 1.0, "p2": 0.0, "entropy": 0.0}


def test_classification_signals_of_a_uniform_prediction_have_the_largest_entropy(module):
    out = module.classification_signals([0.25, 0.25, 0.25, 0.25])
    assert out == {"p1": 0.25, "p2": 0.25, "entropy": 1.0}


def test_classification_signals_of_a_single_class(module):
    assert module.classification_signals([1.0]) == {"p1": 1.0, "p2": 0.0, "entropy": 0.0}


def test_classification_signals_are_rounded_and_kept_in_range(module):
    out = module.classification_signals([1.0000001, 0.0])
    assert out["p1"] == 1.0 and out["entropy"] == 0.0
    assert module.classification_signals([0.123456789, 0.876543211])["p2"] == 0.1235


def test_detection_signals_keep_the_candidates_down_to_half_the_threshold(module):
    boxes = [[0, 0, 10, 10]] * 5
    out = module.detection_signals(boxes, [1, 1, 1, 1, 1], [0.3, 0.9, 0.2, 0.6, 0.25], 100, 100, ["car"], 0.5)
    assert out == {"scores": [0.9, 0.6, 0.3, 0.25]}  # 0.2 is under 0.25, half of 0.5


def test_detection_signals_drop_the_classes_the_project_does_not_have(module):
    boxes = [[0, 0, 10, 10]] * 5
    classes = ["car", None, "bus"]  # class 2 is not written
    out = module.detection_signals(
        boxes, [1, 2, 3, 1, 4], [0.3, 0.99, 0.6, 0.1, 0.95], 100, 100, classes, 0.5
    )
    assert out == {"scores": [0.6, 0.3]}  # class 2 is unmapped, class 4 does not exist, 0.1 is too weak


def test_detection_signals_follow_the_run_options(module):
    boxes = [[0, 0, 10, 10]] * 3
    out = module.detection_signals(
        boxes, [1, 1, 1], [0.9, 0.6, 0.3], 100, 100, ["car"], 0.5, {"max_detections": 2}
    )
    assert out == {"scores": [0.9, 0.6]}


def test_detection_signals_without_candidates_are_empty(module):
    assert module.detection_signals([], [], [], 100, 100, ["car"], 0.5) == {"scores": []}
