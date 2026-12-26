"""Two runs on the same test images: paired bootstrap of the difference and McNemar (#2814)."""

import json
from math import comb

import numpy as np

from activelabel.training.runs import compare_paired as cp
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore


def _accuracy(truth, predicted):
    """The accuracy of one draw, written out (independent of the worker's functions)."""
    return lambda idx: float(np.mean(np.asarray(truth)[idx] == np.asarray(predicted)[idx]))


def test_mcnemar_is_the_exact_two_sided_binomial_test():
    assert cp.mcnemar_exact(0, 0) == 1.0
    assert cp.mcnemar_exact(2, 1) == 1.0  # 2 * (C(3,0) + C(3,1)) / 8 = 1
    assert cp.mcnemar_exact(8, 1) == 2 * (comb(9, 0) + comb(9, 1)) / 2**9  # 0.0390625
    assert cp.mcnemar_exact(1, 8) == cp.mcnemar_exact(8, 1)
    assert cp.mcnemar_exact(6, 0) == 2 / 64


def test_the_paired_draws_are_the_ones_of_each_run_s_interval():
    truth = [0, 0, 1, 1, 2, 2, 3, 3]
    a, b = [0, 3, 1, 1, 2, 2, 3, 3], [0, 0, 1, 1, 2, 0, 3, 3]
    got = cp.paired_bootstrap(8, _accuracy(truth, a), _accuracy(truth, b))
    rng = np.random.default_rng(0)  # the seed and the draws of metric_ci.bootstrap
    diffs = []
    for _ in range(200):
        idx = rng.integers(0, 8, 8)
        diffs.append(_accuracy(truth, b)(idx) - _accuracy(truth, a)(idx))
    low, high = np.percentile(diffs, [2.5, 97.5])
    assert got["value"] == 0.0 and (got["low"], got["high"]) == (low, high)
    assert (got["resamples"], got["discarded"], got["seed"], got["images"]) == (200, 0, 0, 8)


def test_no_interval_with_one_image_or_too_many_discarded_draws():
    assert cp.paired_bootstrap(1, lambda idx: 1.0, lambda idx: 1.0) is None
    assert cp.paired_bootstrap(5, lambda idx: 1.0, lambda idx: None) is None


def test_verdict_by_the_side_of_zero_and_the_direction_of_the_metric():
    assert cp.verdict_of(0.01, 0.2) == cp.BETTER and cp.verdict_of(-0.2, -0.01) == cp.WORSE
    assert cp.verdict_of(-0.1, 0.1) == cp.NO_CLEAR_DIFFERENCE
    assert cp.verdict_of(0.01, 0.2, lower=True) == cp.WORSE  # a larger error is worse


def test_a_verdict_needs_enough_discordant_images_in_its_favour():
    assert cp.guarded(cp.BETTER, {"b_only": 6, "a_only": 0}) == (cp.BETTER, False)
    assert cp.guarded(cp.BETTER, {"b_only": 5, "a_only": 0}) == (cp.NO_CLEAR_DIFFERENCE, True)
    assert cp.guarded(cp.WORSE, {"b_only": 0, "a_only": 2}) == (cp.NO_CLEAR_DIFFERENCE, True)


def _run(store, stats, metric="accuracy", value=None, classes=2, **config):
    """A finished run with its test results, interval and kept statistics."""
    made = store.create(
        RunConfig(**{"dataset": 1, "model": "resnet18", "dataset_fingerprint": "f", **config})
    )
    folder = store.path(made["number"])
    test = {
        metric: value,
        "classes": [f"c{i}" for i in range(classes)],
        "ci": {"metric": metric, "low": 0, "high": 1},
    }
    (folder / "results.json").write_text(json.dumps({"test": test}), encoding="utf-8")
    if stats is not None:
        (folder / "test_images.json").write_text(json.dumps(stats), encoding="utf-8")
    return made["number"]


def _classification(truth, predicted):
    return {"task": "classification", "truth": truth, "predicted": predicted}


def test_a_run_right_on_many_more_images_is_better_with_mcnemar(tmp_path):
    store = RunStore(tmp_path)
    truth = [0, 1] * 20
    a = _run(store, _classification(truth, [t if n < 20 else 1 - t for n, t in enumerate(truth)]))
    b = _run(store, _classification(truth, truth))
    got = cp.compare_runs(store, a, b)
    assert got["verdict"] == cp.BETTER and got["blocked"] is False and got["lower"] is False
    assert got["difference"]["value"] == 0.5 and got["difference"]["low"] > 0
    assert got["discordant"] == {"b_only": 20, "a_only": 0, "floor": 6, "p_value": 2 / 2**20}
    assert cp.compare_runs(store, b, a)["verdict"] == cp.WORSE


def test_few_discordant_images_hold_the_verdict_back(tmp_path):
    store = RunStore(tmp_path)
    truth = [0, 1] * 40
    a = _run(store, _classification(truth, [1 - t if n < 5 else t for n, t in enumerate(truth)]))
    b = _run(store, _classification(truth, truth))
    got = cp.compare_runs(store, a, b)
    assert got["discordant"]["b_only"] == 5
    assert got["difference"]["low"] > 0, "the interval alone would say better"
    assert (got["verdict"], got["blocked"]) == (cp.NO_CLEAR_DIFFERENCE, True)


def test_runs_that_cannot_be_paired_say_why(tmp_path):
    store = RunStore(tmp_path)
    truth = [0, 1, 0, 1]
    base = _run(store, _classification(truth, truth))
    other_version = _run(store, _classification(truth, truth), dataset=2)
    no_stats = _run(store, None)
    other_truth = _run(store, _classification([1, 1, 0, 1], truth))
    macro = _run(store, _classification(truth, truth), metric="macro_f1")
    regression = _run(store, {"task": "regression", "truth": [[1.0]], "predicted": [[1.0]]}, metric="rmse")
    tiny = _run(store, _classification([0], [0]))
    tiny2 = _run(store, _classification([0], [1]))
    reasons = {
        n: cp.compare_runs(store, base, n).get("reason")
        for n in (other_version, no_stats, other_truth, macro, regression)
    }
    assert reasons == {
        other_version: "other_data",
        no_stats: "no_stats",
        other_truth: "other_data",
        macro: "other_metric",
        regression: "other_metric",
    }
    assert cp.compare_runs(store, tiny, tiny2) == {
        "a": tiny,
        "b": tiny2,
        "metric": "accuracy",
        "verdict": cp.UNAVAILABLE,
        "reason": "too_small",
    }


def test_semantic_and_detection_statistics_are_paired_on_the_same_truth():
    matrices = [[[5, 1], [0, 4]], [[3, 0], [2, 5]], [[6, 0], [0, 4]]]
    images, statistic, truth = cp.statistic_of(
        {"task": "semantic", "matrices": matrices}, "pixel_accuracy", 0
    )
    assert images == 3 and truth == [[6, 4], [3, 7], [6, 4]]
    assert statistic(np.arange(3)) == (5 + 4 + 3 + 5 + 6 + 4) / 30
    hits = {
        "task": "detection",
        "metric": "map50",
        "images": 2,
        "classes": {"a": {"gt": [1, 1], "image": [0, 1], "scores": [0.9, 0.8], "hits": [True, False]}},
    }
    images, statistic, truth = cp.statistic_of(hits, "map50", 0)
    assert images == 2 and truth == {"a": [1, 1]} and statistic(np.array([0, 0])) == 1.0
    assert cp.statistic_of(hits, "map50_95", 0) is None
    assert cp.statistic_of({"task": "regression"}, "rmse", 0) is None
