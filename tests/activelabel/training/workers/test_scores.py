"""The confidence a model is evaluated with (``training/workers/scores.py``), #1107."""

import numpy as np

from activelabel.training.workers import coco_metrics
from activelabel.training.workers.scores import EVAL_SCORE_THRESH

GT = {"boxes": np.array([[2.0, 2.0, 12.0, 12.0]]), "labels": np.array([0])}
#: What a barely trained Faster R-CNN answers: the right box, with a score under torchvision's cut of 0.05.
WEAK = {**GT, "scores": np.array([0.02])}


def map50_with(threshold: float) -> float:
    """The mAP50 of the weak predictions after the cut ``threshold``, as the prediction worker applies it."""
    keep = WEAK["scores"] >= threshold
    pred = {key: value[keep] for key, value in WEAK.items()}
    evaluation = coco_metrics.DetectionEvaluation(1, "detection")
    evaluation.add(pred, GT)
    return float(evaluation.result(["a"])["map50"])


def test_a_model_with_only_low_scores_has_a_map_above_zero_when_nothing_is_cut():
    assert map50_with(0.05) == 0.0  # the old evaluation of a saved detector: no detection left, mAP 0
    assert map50_with(EVAL_SCORE_THRESH) > 0.0
