"""The scores of the segmentation worker (``segmentation_eval.py``)."""

import pytest
from segmentation_cases import CLASSES
from worker_loader import load_worker


@pytest.fixture(scope="module")
def scores():
    return load_worker("segmentation_eval")


# classes: background, cat, dog. matrix[true][predicted]
MATRIX = [[50, 5, 5], [10, 20, 0], [0, 10, 0]]


def test_confusion_and_metrics(scores):
    cat = scores.class_scores(MATRIX, 1)  # tp 20, support 30, predicted 35
    assert cat[0] == pytest.approx(20 / 45) and cat[1] == pytest.approx(40 / 65)
    assert cat[2:] == (30, 35)
    dog = scores.class_scores(MATRIX, 2)  # tp 0, support 10, predicted 5
    assert dog[0] == 0 and dog[1] == 0
    miou, dice = scores.mean_scores(MATRIX)  # background excluded
    assert miou == pytest.approx((20 / 45 + 0) / 2)
    assert dice == pytest.approx((40 / 65 + 0) / 2)
    assert scores.pixel_accuracy(MATRIX) == pytest.approx(70 / 100)
    ev = scores.evaluation(MATRIX, CLASSES)
    assert ev["classes"] == ["background", "cat", "dog"]
    assert ev["background_iou"] == pytest.approx(50 / 70)
    assert ev["per_class"]["background"]["support"] == 60
    assert ev["per_class"]["cat"]["iou"] == pytest.approx(20 / 45)
    assert ev["confusion_matrix"] == MATRIX


def test_absent_classes_do_not_count(scores):
    only_bg = [[10, 0, 0], [0, 0, 0], [0, 0, 0]]
    assert scores.mean_scores(only_bg) == (0.0, 0.0)
    assert scores.pixel_accuracy(only_bg) == 1.0
    # dog never appears in truth or prediction: the mean is over cat only
    m = [[8, 2, 0], [0, 4, 0], [0, 0, 0]]
    assert scores.mean_scores(m)[0] == pytest.approx(4 / 6)
    assert scores.pixel_accuracy([[0, 0], [0, 0]]) == 0.0
