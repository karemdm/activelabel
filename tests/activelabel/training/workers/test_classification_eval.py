"""The scores of the classification worker (``classification_eval.py``)."""

import json

import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def scores():
    return load_worker("classification_eval")


def test_worker_metrics(scores):
    truth, pred = [0, 0, 1, 1, 2], [0, 1, 1, 1, 0]
    ev = scores.evaluation(truth, pred, ["a", "b", "c"])
    assert ev["confusion_matrix"] == [[1, 1, 0], [0, 2, 0], [1, 0, 0]]
    assert ev["accuracy"] == pytest.approx(0.6)
    assert ev["per_class"]["a"] == {"precision": 0.5, "recall": 0.5, "f1": 0.5, "support": 2}
    assert ev["per_class"]["b"]["precision"] == pytest.approx(2 / 3) and ev["per_class"]["b"]["recall"] == 1
    assert ev["per_class"]["c"]["f1"] == 0
    assert ev["macro_f1"] == pytest.approx((0.5 + 0.8 + 0.0) / 3)
    assert scores.macro_f1([[2, 0], [0, 0]]) == 1.0  # a class absent everywhere does not count
    assert scores.macro_f1([[1, 1], [0, 0]]) == pytest.approx(2 / 3)  # nor one only predicted (#2360)
    assert scores.accuracy([[0, 0], [0, 0]]) == 0.0


def test_the_test_part_keeps_its_classes_and_the_interval_of_the_metric(scores, tmp_path):
    truth = [0, 1, 2] * 10
    predicted = [0, 1, 2] * 8 + [1, 2, 0] * 2
    test = {"classes": ["a", "b", "c"]}
    scores.add_test_ci(tmp_path, test, truth, predicted, "macro_f1")
    assert test["ci"]["metric"] == "macro_f1" and test["ci"]["low"] <= 0.8 <= test["ci"]["high"]
    saved = json.loads((tmp_path / "test_images.json").read_text(encoding="utf-8"))
    assert saved == {"task": "classification", "truth": truth, "predicted": predicted}
    alone = {"classes": ["a"]}
    scores.add_test_ci(tmp_path, alone, [0], [0], "accuracy")  # one image: no interval
    assert "ci" not in alone
