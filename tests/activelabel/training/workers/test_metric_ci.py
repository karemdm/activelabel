import json
from functools import partial

import numpy as np
import pytest

from activelabel.training.workers import (
    classification_eval,
    coco_metrics,
    metric_ci,
    regression_eval,
    segmentation_eval,
)


def _accuracy(matrix):
    return sum(matrix[i][i] for i in range(len(matrix))) / sum(map(sum, matrix))


def _mean_recall(matrix):
    """A metric that averages over the classes (stands in for the macro F1 here)."""
    rows = [(row[i], sum(row)) for i, row in enumerate(matrix) if sum(row)]
    return float(np.mean([tp / n for tp, n in rows]))


def _first_mae(rows, preds):
    errors = [abs(p[0] - r[0]) for r, p in zip(rows, preds, strict=True)]
    return sum(errors) / len(errors)


def test_the_interval_is_reproducible_and_holds_the_value():
    truth = [0, 1] * 25
    predicted = [0, 1] * 20 + [1, 0] * 5
    ci = metric_ci.classification_ci(truth, predicted, 2, "accuracy", _accuracy, averaged=False)
    again = metric_ci.classification_ci(truth, predicted, 2, "accuracy", _accuracy, averaged=False)
    assert ci == again
    assert ci["metric"] == "accuracy" and ci["level"] == 0.95 and ci["resamples"] == metric_ci.RESAMPLES
    assert ci["low"] <= 0.8 <= ci["high"] and ci["low"] < ci["high"]
    assert ci["discarded"] == 0 and ci["images"] == 50 and ci["seed"] == metric_ci.SEED
    other = metric_ci.bootstrap(50, lambda idx: float(np.mean(np.asarray(truth)[idx])), "x", seed=1)
    assert other["seed"] == 1


def test_draws_that_lose_a_rare_class_are_discarded_and_counted():
    truth = [0] * 19 + [1]  # one image of the rare class: (19/20)^20 of the draws lose it
    predicted = list(truth)
    ci = metric_ci.classification_ci(truth, predicted, 2, "macro_f1", _mean_recall, averaged=True)
    assert 40 < ci["discarded"] < 110
    assert ci["low"] == ci["high"] == 1.0
    plain = metric_ci.classification_ci(truth, predicted, 2, "accuracy", _accuracy, averaged=False)
    assert plain["discarded"] == 0


def test_no_interval_when_most_draws_are_discarded_or_too_few_images():
    assert metric_ci.bootstrap(10, lambda idx: None, "x") is None
    assert metric_ci.bootstrap(1, lambda idx: 1.0, "x") is None
    assert metric_ci.bootstrap(10, lambda idx: float("nan"), "x") is None


def test_segmentation_sums_the_matrices_of_the_drawn_images():
    good = [[90, 0, 0], [0, 10, 0], [0, 0, 0]]
    bad = [[80, 10, 0], [5, 5, 0], [0, 0, 0]]
    rare = [[50, 0, 0], [0, 0, 0], [0, 0, 50]]
    images = [good] * 10 + [bad] * 9 + [rare]
    ci = metric_ci.segmentation_ci(images, "pixel_accuracy", _accuracy, averaged=False)
    full = _accuracy(np.sum(images, axis=0).tolist())
    assert ci["low"] <= full <= ci["high"] and ci["discarded"] == 0
    averaged = metric_ci.segmentation_ci(images, "miou", _mean_recall, averaged=True)
    assert averaged["discarded"] > 0  # the draws without the image of class 2
    assert metric_ci.segmentation_ci([], "miou", _mean_recall, averaged=True) is None


def test_regression_discards_draws_where_a_target_has_no_value():
    truth = [[float(i), None] for i in range(19)] + [[19.0, 5.0]]
    predicted = [[float(i) + (1 if i % 2 else -1), 4.0] for i in range(20)]
    ci = metric_ci.regression_ci(truth, predicted, "mae", _first_mae)
    assert ci["metric"] == "mae" and ci["discarded"] > 0
    assert ci["low"] <= 1.0 <= ci["high"]


def test_regression_r2_discards_draws_where_a_target_no_longer_varies():
    b = [None] * 44 + [1.0] * 5 + [9.0]  # b varies only through the last image
    truth = [[float(i), v] for i, v in enumerate(b)]
    predicted = [
        [float(i) + (0.5 if i % 2 else -0.5), 5.0 if v is None else v + 0.2] for i, v in enumerate(b)
    ]
    score = partial(regression_eval.selection_value, targets=["a", "b"], spreads=None, key="r2")
    full = score(truth, predicted)
    ci = metric_ci.regression_ci(truth, predicted, "r2", score)
    assert ci["discarded"] > 0  # the draws without the 9 of b
    assert ci["low"] <= full <= ci["high"] and ci["low"] > 0.9


def _evaluation():
    """Six photos, two classes: a perfect detection of class 0 and, on class 1, a miss and a false alarm."""
    ev = coco_metrics.DetectionEvaluation(2, "detection")
    box = np.array([[0, 0, 10, 10]], dtype=float)
    for i in range(6):
        gt = {"boxes": box, "labels": np.array([i % 2])}
        found = i % 4 != 3
        pred = {
            "boxes": np.vstack([box, [[50, 50, 60, 60]]]) if found else np.zeros((0, 4)),
            "scores": np.array([0.9, 0.3]) if found else np.zeros(0),
            "labels": np.array([i % 2, 1]) if found else np.zeros(0, dtype=int),
        }
        ev.add(pred, gt, (100, 100))
    return ev


def test_detection_per_image_hits_give_back_the_map50_of_the_whole_part():
    ev = _evaluation()
    hits = ev.image_hits(["cat", "dog"])
    assert hits["metric"] == "map50" and hits["images"] == 6
    assert hits["classes"]["cat"]["gt"] == [1, 0, 1, 0, 1, 0]
    assert len(hits["classes"]["dog"]["scores"]) == len(hits["classes"]["dog"]["image"])
    classes = [
        (np.asarray(c["gt"]), np.asarray(c["image"]), np.asarray(c["scores"]), np.asarray(c["hits"]))
        for c in hits["classes"].values()
    ]
    whole = metric_ci._detection_statistic(classes, 6, np.arange(6))
    assert whole == ev.result(["cat", "dog"])["map50"]
    ci = metric_ci.detection_ci(hits)
    assert ci["metric"] == "map50" and ci["low"] <= whole <= ci["high"]
    assert ci == metric_ci.detection_ci(json.loads(json.dumps(hits)))  # the same from the saved file


def test_instances_use_the_mask_map_and_keypoints_have_no_interval():
    inst = coco_metrics.DetectionEvaluation(1, "instance")
    mask = np.zeros((1, 8, 8))
    mask[0, :4, :4] = 1
    for _ in range(3):
        one = {"boxes": np.array([[0, 0, 4, 4]], dtype=float), "labels": np.array([0]), "masks": mask}
        inst.add({**one, "scores": np.array([0.8])}, one)
    assert inst.image_hits(["a"])["metric"] == "mask_map50"
    assert coco_metrics.DetectionEvaluation(1, "keypoints").image_hits(["a"]) is None
    assert metric_ci.detection_ci(None) is None
    assert metric_ci.detection_ci({"metric": "map50", "images": 0, "classes": {}}) is None


def test_validation_detection_gives_the_map50_and_map50_95_with_their_interval():
    """#4235: every mAP of the validation part has its interval; the mAP50-95 averages the IoU thresholds."""
    ev = _evaluation()
    kinds = ev.threshold_hits(["cat", "dog"])
    assert [k["prefix"] for k in kinds] == [""] and len(kinds[0]["thresholds"]) == 10
    whole = ev.result(["cat", "dog"])
    assert whole["images"] == 6  # the n of every number
    cis = metric_ci.detection_cis(kinds)
    assert set(cis) == {"map50", "map50_95"}
    for metric in cis:
        assert cis[metric]["low"] <= whole[metric] + 1e-9 and whole[metric] - 1e-9 <= cis[metric]["high"]
    levels = [metric_ci._class_arrays(level) for level in kinds[0]["thresholds"]]
    assert metric_ci._levels_statistic(levels, 6, np.arange(6)) == pytest.approx(whole["map50_95"])
    assert cis == metric_ci.detection_cis(json.loads(json.dumps(kinds)))
    assert metric_ci.detection_cis([]) == {}


def test_validation_instances_and_keypoints_give_every_kind_of_map():
    inst = coco_metrics.DetectionEvaluation(1, "instance")
    mask = np.zeros((1, 8, 8))
    mask[0, :4, :4] = 1
    for _ in range(3):
        one = {"boxes": np.array([[0, 0, 4, 4]], dtype=float), "labels": np.array([0]), "masks": mask}
        inst.add({**one, "scores": np.array([0.8])}, one)
    kinds = inst.threshold_hits(["a"])
    assert [k["prefix"] for k in kinds] == ["", "mask_"]
    assert set(metric_ci.detection_cis(kinds)) == {"map50", "map50_95", "mask_map50", "mask_map50_95"}
    points = coco_metrics.DetectionEvaluation(1, "keypoints").threshold_hits(["a"])
    assert [k["prefix"] for k in points] == ["", "kp_"]


def test_validation_segmentation_gives_every_mean_its_interval():
    good = [[90, 0, 0], [0, 10, 0], [0, 0, 5]]
    bad = [[80, 10, 0], [5, 5, 0], [0, 1, 4]]
    images = [good] * 8 + [bad] * 8
    cis = segmentation_eval.part_intervals(images)
    whole = segmentation_eval.evaluation(np.sum(images, axis=0).tolist(), ["a", "b"])
    assert set(cis) == {"miou", "dice", "pixel_accuracy"}
    for metric, ci in cis.items():
        assert ci["metric"] == metric and ci["images"] == 16
        assert ci["low"] <= whole[metric] <= ci["high"]
    assert segmentation_eval.part_intervals([]) == {}


def test_validation_regression_gives_every_mean_its_interval():
    truth = [[float(i), float(i % 5)] for i in range(20)]
    predicted = [[float(i) + (1 if i % 2 else -1), float(i % 5) + 0.5] for i in range(20)]
    one = regression_eval.part_intervals([r[:1] for r in truth], [p[:1] for p in predicted], ["a"], [1.0])
    assert set(one) == {"mae", "rmse", "r2"}
    assert one["mae"]["low"] <= 1.0 <= one["mae"]["high"]
    two = regression_eval.part_intervals(truth, predicted, ["a", "b"], [5.0, 1.4])
    assert set(two) == {"mae", "rmse", "r2", "mae_norm", "rmse_norm"}


def test_the_detection_stats_go_to_their_file_and_the_interval_to_the_result(tmp_path):
    test = {"map50": 0.5, "image_hits": _evaluation().image_hits(["cat", "dog"])}
    metric_ci.add_detection_ci(tmp_path, test)
    assert "image_hits" not in test and test["ci"]["metric"] == "map50"
    saved = json.loads((tmp_path / metric_ci.STATS_FILE).read_text(encoding="utf-8"))
    assert saved["task"] == "detection" and saved["images"] == 6
    nothing = {"map50": 0.5}
    metric_ci.add_detection_ci(tmp_path, nothing)
    assert nothing == {"map50": 0.5}


def test_ratio_is_zero_when_the_denominator_is_zero_and_shared_by_both_evaluations():
    assert metric_ci.ratio(1, 4) == 0.25 and metric_ci.ratio(3, 0) == 0.0
    assert classification_eval.ratio is metric_ci.ratio and segmentation_eval.ratio is metric_ci.ratio
