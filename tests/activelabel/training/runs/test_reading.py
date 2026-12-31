import numpy as np
import pytest

from activelabel.training.runs.reading import (
    FLOOR,
    best_reading,
    macro_f1s,
    matrix_interval,
    part_images,
    part_intervals,
    reading,
    wilson,
    with_intervals,
)
from activelabel.training.workers.classification_eval import macro_f1
from activelabel.training.workers.metric_ci import RESAMPLES, classification_ci


def test_wilson_matches_the_known_values():
    low, high = wilson(0.75, 24)
    assert low == pytest.approx(0.5509, abs=1e-3)
    assert high == pytest.approx(0.8803, abs=1e-3)
    assert wilson(0.0, 8)[0] == 0.0
    assert wilson(1.0, 8)[1] == 1.0


def test_part_images_from_images_or_the_matrix():
    assert part_images({"images": 8}) == 8
    assert part_images({"confusion_matrix": [[2, 1], [0, 3]]}) == 6
    assert part_images({}) is None
    assert part_images({"miou": 0.5, "pixel_accuracy": 0.9, "confusion_matrix": [[900, 5], [3, 92]]}) is None
    assert part_images(None) is None


def test_reading_prefers_the_bootstrap_and_marks_the_floor():
    part = {"accuracy": 0.875, "images": 8, "ci": {"metric": "accuracy", "low": 0.625, "high": 1.0}}
    found = reading(part, "accuracy")
    assert found == {
        "value": 0.875,
        "n": 8,
        "low": 0.625,
        "high": 1.0,
        "interval": "bootstrap",
        "short": True,
        "floor": FLOOR,
    }


def test_reading_wilson_for_accuracy_none_for_others():
    part = {"accuracy": 0.75, "macro_f1": 0.7, "confusion_matrix": [[12, 0], [6, 6]]}
    assert reading(part, "accuracy")["interval"] == "wilson"
    assert reading(part, "accuracy")["short"] is False
    other = reading(part, "macro_f1")  # drawn again from the matrix (#4235)
    assert (other["interval"], other["n"]) == ("bootstrap", 24)
    assert other["low"] <= other["value"] <= other["high"]
    assert reading({"macro_f1": 0.7, "images": 24}, "macro_f1")["interval"] is None  # no matrix, no interval
    assert reading(part, "map50") is None


def test_best_reading_only_for_the_value_of_the_validation_part():
    results = {"val": {"accuracy": 0.75, "confusion_matrix": [[3, 1], [1, 3]]}}
    assert best_reading(results, "accuracy", 0.75)["short"] is True
    assert best_reading(results, "accuracy", 0.7) is None  # a mean over folds
    assert best_reading(None, "accuracy", 0.75) is None


# a validation part as the classification worker writes it (classification.py ``_results``)
VAL = {
    "loss": 0.61,
    "accuracy": 0.75,
    "macro_f1": 0.756,
    "per_class": {"cat": {"precision": 0.8, "recall": 0.67, "f1": 0.73, "support": 6}},
    "confusion_matrix": [[4, 2, 0], [1, 5, 0], [1, 0, 3]],
    "classes": ["cat", "dog", "fox"],
}


def test_macro_f1s_matches_the_worker():
    matrix = [[4, 2, 0], [1, 5, 0], [0, 0, 0]]
    classes = np.array([0, 1])
    assert macro_f1s(np.asarray([matrix]), classes)[0] == pytest.approx(macro_f1(matrix))


def test_matrix_interval_is_close_to_the_bootstrap_of_the_worker():
    truth = [0] * 6 + [1] * 6 + [2] * 4
    predicted = [0, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 1, 0, 2, 2, 2]
    worker = classification_ci(truth, predicted, 3, "macro_f1", macro_f1, True)
    ours = matrix_interval(((4, 2, 0), (1, 5, 0), (1, 0, 3)), "macro_f1")
    assert ours["metric"] == "macro_f1" and ours["images"] == 16 and ours["resamples"] == RESAMPLES
    assert ours["low"] == pytest.approx(worker["low"], abs=0.08)
    assert ours["high"] == pytest.approx(worker["high"], abs=0.08)
    assert matrix_interval(((1,),), "macro_f1") is None  # one image
    assert matrix_interval(((4, 2), (1, 5)), "accuracy") is None  # the accuracy keeps its Wilson interval


def test_matrix_interval_all_right_is_the_wilson_interval():
    ours = matrix_interval(((12, 0), (0, 12)), "macro_f1")
    assert ours["bound"] == "wilson"
    assert (ours["low"], ours["high"]) == pytest.approx(wilson(1.0, 24))
    assert (
        reading({"macro_f1": 1.0, "confusion_matrix": [[12, 0], [0, 12]]}, "macro_f1")["interval"] == "wilson"
    )


def test_part_intervals_keeps_what_the_worker_recorded():
    recorded = {"low": 0.4, "high": 0.6, "metric": "miou"}
    part = {
        "miou": 0.5,
        "cis": {"miou": recorded, "dice": {"low": None}},
        "ci": {"metric": "miou", "low": 0, "high": 1},
    }
    assert part_intervals(part) == {"miou": recorded}
    assert part_intervals(None) == {}
    assert set(part_intervals(VAL)) == {"macro_f1"}


def test_with_intervals_marks_the_part_of_each_interval():
    results = with_intervals({"val": VAL, "test": None, "metric": "macro_f1"})
    assert results["val"]["cis"]["macro_f1"]["part"] == "val"
    assert results["test"] is None and "cis" not in VAL
    assert with_intervals(None) is None
    short = reading(with_intervals({"val": {**VAL, "confusion_matrix": [[3, 1], [1, 3]]}})["val"], "macro_f1")
    assert short["short"] is True and short["low"] is not None  # under the floor: value and interval kept
