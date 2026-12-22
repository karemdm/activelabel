import json

import numpy as np

from activelabel.training.workers import classification_eval, coco_metrics, metric_ci, segmentation_eval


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
