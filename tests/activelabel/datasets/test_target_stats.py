"""The values of the targets of a regression split, part by part (#961)."""

import pytest
from dataset_cases import build_values, plan

from activelabel.datasets.target_stats import (
    bin_edges,
    correlations,
    histogram,
    quantile,
    target_stats,
    target_warnings,
)
from activelabel.labels.model import Label


def _labels(values):
    """image id -> labels from ``{id: {target: value}}``."""
    return {i: [Label(t, value=v) for t, v in tv.items()] for i, tv in values.items()}


def test_quantile_bins_and_histogram_share_the_same_edges():
    assert quantile([1.0, 2.0, 3.0, 4.0], 0.25) == pytest.approx(1.75)
    assert quantile([5.0], 0.75) == 5.0
    edges = bin_edges([0.0, 10.0, 5.0], 5)
    assert edges == [0.0, 10 / 3, 20 / 3, 10.0]  # three distinct values: three bins
    assert bin_edges([2.0, 2.0]) == [2.0, 2.0]
    assert histogram([0.0, 10.0, 9.9], [0.0, 5.0, 10.0]) == [1, 2]
    assert histogram([2.0, 2.0], [2.0, 2.0]) == [2]


def test_shift_outside_range_and_tukey_outliers_use_the_training_part():
    train = {f"t{k}": {"age": float(k)} for k in range(10)}  # 0..9, sd about 2.87
    val = {"v0": {"age": 4.5}, "v1": {"age": 30.0}}  # 30 is outside the training range and a Tukey outlier
    test = {"s0": {"age": 9.0}}
    slots = {"train": list(train), "val": list(val), "test": list(test)}
    report = target_stats(slots, _labels({**train, **val, **test}), ["age"])
    item = report["targets"][0]
    assert item["target"] == "age" and item["edges"][0] == 0.0 and item["edges"][-1] == 30.0
    assert item["parts"]["train"]["shift"] is None and item["parts"]["train"]["outside"] == 0
    assert item["parts"]["val"]["outside"] == 1 and item["parts"]["val"]["shift"] == pytest.approx(
        4.44, abs=0.01
    )
    assert item["parts"]["test"]["outside"] == 0
    assert sum(item["parts"]["val"]["hist"]) == 2
    assert item["outliers"]["count"] == 1 and item["outliers"]["examples"] == [
        {"id": "v1", "value": 30.0, "part": "val"}
    ]
    assert target_warnings(report) == [
        {"code": "target_out_of_range", "target": "age", "count": 1, "part": "val"}
    ]
    assert report["correlations"] == []


def test_kfold_compares_each_fold_with_the_other_folds():
    values = {"a": {"w": 1.0}, "b": {"w": 2.0}, "c": {"w": 3.0}, "d": {"w": 100.0}, "e": {"w": 2.5}}
    slots = {"fold0": ["a", "b"], "fold1": ["c", "d"], "test": ["e"]}
    report = target_stats(slots, _labels(values), ["w"])
    parts = report["targets"][0]["parts"]
    assert parts["fold0"]["outside"] == 2  # 1 and 2 are below the range of fold1 (3..100)
    assert parts["fold1"]["outside"] == 2  # 3 and 100 are above the range of fold0 (1..2)
    assert parts["test"]["outside"] == 0
    warnings = target_warnings(report)
    assert {"code": "target_out_of_range", "target": "w", "count": 2, "part": "fold", "fold": 1} in warnings


def test_correlation_of_two_targets_over_the_images_with_both():
    per = {
        "x": {"a": 1.0, "b": 2.0, "c": 3.0, "d": 4.0},
        "y": {"a": 2.0, "b": 4.0, "c": 6.0},
        "z": {"a": 1.0, "b": 1.0, "c": 1.0},
    }
    out = correlations(per, ["x", "y", "z"])
    assert out[0] == {"a": "x", "b": "y", "r": 1.0, "n": 3}
    assert out[1]["r"] is None and out[2]["r"] is None  # z is constant


def test_a_regression_plan_has_the_target_stats_for_the_split_and_for_kfold(tmp_path):
    values = {f"i{k:03d}": {"age": float(k), "height": 100.0 + 2 * k} for k in range(60)}
    pdir, project = build_values(tmp_path, values)
    p = plan(pdir, project, split={"train": 60, "val": 20, "test": 20})
    report = p.stats["targets"]
    assert [t["target"] for t in report["targets"]] == ["age", "height"]
    assert set(report["targets"][0]["parts"]) == {"train", "val", "test"}
    assert report["correlations"][0]["r"] == 1.0
    k = plan(pdir, project, kfold=3)
    assert set(k.stats["targets"]["targets"][0]["parts"]) == {"fold0", "fold1", "fold2", "test"}
