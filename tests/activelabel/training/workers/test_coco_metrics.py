"""COCO-style metrics shared by the detection and YOLO workers (``training/workers/coco_metrics.py``)."""

import numpy as np
import pytest

from activelabel.training.workers import coco_metrics


def test_iou():
    a = [[0, 0, 10, 10]]
    got = coco_metrics.box_iou(a, [[0, 0, 10, 10], [5, 0, 15, 10], [20, 20, 30, 30]])[0]
    assert got == pytest.approx([1.0, 1 / 3, 0.0])
    assert coco_metrics.box_iou([], a).shape == (0, 1)
    m1 = np.zeros((1, 4, 4), np.uint8)
    m1[0, :2] = 1
    m2 = np.zeros((1, 4, 4), np.uint8)
    m2[0, :, :1] = 1
    assert coco_metrics.mask_iou(m1, m2)[0, 0] == pytest.approx(2 / 10)


def test_average_precision():
    assert coco_metrics.average_precision([0.9], [True], 1) == 1.0
    assert coco_metrics.average_precision([0.9], [True], 2) == pytest.approx(51 / 101)  # recall stops at 0.5
    assert coco_metrics.average_precision([], [], 2) == 0.0
    # hit, miss, hit: precision 1, 1/2, 2/3 -> envelope 1, 2/3, 2/3; recall .5, .5, 1
    ap = coco_metrics.average_precision([0.9, 0.8, 0.7], [True, False, True], 2)
    assert ap == pytest.approx((51 * 1.0 + 50 * 2 / 3) / 101)


def test_accumulator():
    acc = coco_metrics.APAccumulator(2)
    gt = np.array([0, 1])
    ious = np.array([[1.0, 0.0], [0.0, 0.6]])  # class 1 matches up to IoU 0.60
    acc.add(np.array([0.9, 0.8]), np.array([0, 1]), gt, ious)
    out = acc.summary(["a", "b"])
    assert out["per_class"]["a"]["ap50_95"] == 1.0
    assert out["per_class"]["b"]["ap50"] == 1.0
    assert out["per_class"]["b"]["ap50_95"] == pytest.approx(0.3)  # thresholds .50 .55 .60 of ten
    assert out["map50"] == 1.0 and out["map50_95"] == pytest.approx(0.65)
    empty = coco_metrics.APAccumulator(2)
    empty.add(np.array([0.5]), np.array([0]), np.array([], int), np.zeros((1, 0)))
    assert empty.summary(["a", "b"]) == {"map50": 0.0, "map50_95": 0.0, "per_class": {}}
    miss = coco_metrics.APAccumulator(1)
    miss.add(np.array([]), np.array([], int), np.array([0]), np.zeros((0, 1)))
    assert miss.summary(["a"])["map50"] == 0.0


def test_accumulator_curves_follow_the_ap50_matching():
    acc = coco_metrics.APAccumulator(2)
    ious = np.array([[0.9, 0.0], [0.3, 0.0], [0.0, 0.0]])  # the second "a" overlaps too little: wrong
    acc.add(np.array([0.9, 0.4, 0.2]), np.array([0, 0, 1]), np.array([0, 1]), ious)
    report = acc.curve_report(["a", "b"], "box")
    assert report["match"] == "box" and report["iou"] == 0.5
    assert len(report["confidence"]) == len(report["classes"]["a"]["f1"]) <= 101
    a, b = report["classes"]["a"], report["classes"]["b"]
    at = report["confidence"].index(0.5)
    assert (a["precision"][at], a["recall"][at]) == (1.0, 1.0)  # only the 0.9 detection is that confident
    assert (a["precision"][0], a["recall"][0]) == (0.5, 1.0)
    assert b["recall"] == [0.0] * len(b["recall"]) and a["support"] == 1 and b["support"] == 1


def test_accumulator_needs_the_half_iou_threshold():
    """ap50 must be the AP at IoU 0.5, never another threshold standing in for it."""
    with pytest.raises(ValueError, match="0.5"):
        coco_metrics.APAccumulator(1, thresholds=[0.75])
    assert coco_metrics.APAccumulator(1, thresholds=[0.5, 0.75]).thresholds == [0.5, 0.75]


def test_oks_and_keypoint_map():
    gt = np.array([[[10, 10, 2], [30, 10, 2], [20, 40, 0]]], dtype=np.float32)
    area = np.array([30.0 * 30.0])
    same = coco_metrics.oks_matrix(gt.copy(), gt, area)
    assert same.shape == (1, 1) and same[0, 0] == pytest.approx(1.0)
    near = coco_metrics.oks_matrix(gt + np.array([1, 1, 0], dtype=np.float32), gt, area)[0, 0]
    far = coco_metrics.oks_matrix(gt + np.array([100, 100, 0], dtype=np.float32), gt, area)[0, 0]
    assert 0.9 < near < 1.0 and far < 0.01  # the unlabelled third point does not count
    assert coco_metrics.oks_matrix(gt, np.zeros((1, 3, 3)), area)[0, 0] == 0.0
    assert coco_metrics.oks_matrix(np.zeros((0, 3, 3)), gt, area).shape == (0, 1)
    acc = coco_metrics.APAccumulator(1)
    acc.add([0.9], [0], [0], same)
    assert acc.summary(["a"])["map50_95"] == pytest.approx(1.0)
    wrong = coco_metrics.APAccumulator(1)
    wrong.add([0.9], [0], [0], far)
    assert wrong.summary(["a"])["map50"] == 0.0


def test_ignored_objects_follow_coco():
    """#345: an ignored object is not counted, and a detection matching only it is neither TP nor FP."""
    ious = np.array([[0.9, 0.0], [0.0, 0.8], [0.0, 0.0]])  # det 0 on the object, det 1 on the ignored one
    acc = coco_metrics.APAccumulator(1, thresholds=[0.5])
    acc.add([0.6, 0.95, 0.9], [0, 0, 0], [0, 0], ious, ignore=[False, True])
    # support 1; ranked: 0.95 dropped (matches only the ignored object), 0.9 false positive, 0.6 hit
    # -> precision 1/2 at recall 1: AP 0.5 (with 0.95 counted as a false positive it would be 1/3)
    out = acc.summary(["a"])["per_class"]["a"]
    assert out["support"] == 1 and out["ap50"] == pytest.approx(0.5)
    only = coco_metrics.APAccumulator(1, thresholds=[0.5])
    only.add([0.9], [0], [0], np.array([[0.7]]), ignore=[True])
    assert only.summary(["a"]) == {"map50": 0.0, "map50_95": 0.0, "per_class": {}}


def test_oks_of_an_object_without_points_uses_its_enlarged_box():
    """COCO: with no labelled point, each predicted point is measured to the box enlarged 3x (0 inside)."""
    gt = np.zeros((1, 2, 3))
    box = np.array([[10.0, 10.0, 20.0, 20.0]])  # enlarged: 0..30 on both axes
    inside = np.array([[[5.0, 5.0, 1], [25.0, 25.0, 1]]])
    assert coco_metrics.oks_matrix(inside, gt, [100.0], box, [0.5, 0.5])[0, 0] == pytest.approx(1.0)
    outside = np.array([[[40.0, 15.0, 1], [15.0, 15.0, 1]]])  # 10 px right of the enlarged box
    # sigma 1/2 -> variance 1, denominator 2 * 1 * 100: (exp(-100 / 200) + 1) / 2
    oks = coco_metrics.oks_matrix(outside, gt, [100.0], box, [0.5, 0.5])[0, 0]
    assert oks == pytest.approx((np.exp(-0.5) + 1) / 2)
    assert coco_metrics.oks_matrix(inside, gt, [100.0])[0, 0] == 0.0  # without boxes: no fallback


def test_detection_evaluation_scores_boxes_masks_and_points():
    """One evaluator for every worker: boxes always, masks or OKS by task, the matrix by the drawn shape."""
    masks = np.zeros((1, 20, 20), bool)
    masks[0, 2:12, 2:12] = True
    gt = {"boxes": np.array([[2.0, 2.0, 12.0, 12.0]]), "labels": np.array([0]), "masks": masks}
    shifted = np.zeros((1, 20, 20), bool)
    shifted[0, 2:12, 4:14] = True  # mask IoU 80/120: a hit at 0.5, a miss from 0.7 on
    pred = {"boxes": gt["boxes"], "scores": np.array([0.9]), "labels": np.array([0]), "masks": shifted}
    instance = coco_metrics.DetectionEvaluation(2, "instance")
    instance.add(pred, gt)
    result = instance.result(["a", "b"])
    assert result["map50_95"] == 1.0 and result["mask_map50"] == 1.0 and 0 < result["mask_map50_95"] < 1
    assert result["curves"]["match"] == "mask" and "kp_map50" not in result
    points = coco_metrics.DetectionEvaluation(2, "keypoints")
    gt_points = {"boxes": gt["boxes"], "labels": gt["labels"], "keypoints": np.array([[[5.0, 5.0, 2]]])}
    points.add({**pred, "keypoints": np.array([[[5.0, 5.0, 1]]])}, gt_points)
    assert points.result(["a", "b"])["kp_map50_95"] == 1.0
