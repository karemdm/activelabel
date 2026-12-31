import pytest

from activelabel.training.runs.reading import FLOOR, best_reading, part_images, reading, wilson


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
    other = reading(part, "macro_f1")
    assert (other["interval"], other["low"], other["n"]) == (None, None, 24)
    assert reading(part, "map50") is None


def test_best_reading_only_for_the_value_of_the_validation_part():
    results = {"val": {"accuracy": 0.75, "confusion_matrix": [[3, 1], [1, 3]]}}
    assert best_reading(results, "accuracy", 0.75)["short"] is True
    assert best_reading(results, "accuracy", 0.7) is None  # a mean over folds
    assert best_reading(None, "accuracy", 0.75) is None
