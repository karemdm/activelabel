"""The scores of the regression worker (``regression_eval.py``): per target, overall, the selection."""

import math

import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def scores():
    return load_worker("regression_eval")


def test_metrics_per_target_and_over_the_targets(scores):
    truth = [[1.0, 10.0], [2.0, None], [3.0, 30.0]]
    predicted = [[1.0, 12.0], [3.0, 0.0], [3.0, 28.0]]
    ev = scores.evaluation(truth, predicted, ["a", "b"])
    a, b = ev["per_target"]["a"], ev["per_target"]["b"]
    assert (
        a["count"] == 3 and a["mae"] == pytest.approx(1 / 3) and a["rmse"] == pytest.approx(math.sqrt(1 / 3))
    )
    assert a["r2"] == pytest.approx(1 - 1 / 2)  # squared error 1, total 2
    assert a["std_true"] == pytest.approx(math.sqrt(2 / 3)) and a["std_pred"] == pytest.approx(
        math.sqrt(8 / 9)
    )
    assert b["count"] == 2 and b["mae"] == pytest.approx(2.0) and b["r2"] == pytest.approx(1 - 8 / 200)
    assert ev["rmse"] == pytest.approx((a["rmse"] + b["rmse"]) / 2)
    assert ev["points"] == {"a": [[1.0, 1.0], [2.0, 3.0], [3.0, 3.0]], "b": [[10.0, 12.0], [30.0, 28.0]]}


def test_a_target_without_spread_or_values_is_safe(scores):
    empty = {
        "mae": 0.0,
        "rmse": 0.0,
        "r2": 0.0,
        "count": 0,
        "nmae": 0.0,
        "nrmse": 0.0,
        "std_true": 0.0,
        "std_pred": 0.0,
    }
    assert scores._one_target([], []) == empty
    assert scores._one_target([5.0, 5.0], [5.0, 6.0])["r2"] is None  # R² is not defined


def test_a_target_without_variation_stays_out_of_the_mean_r2(scores):
    overall, per_target = scores.overall_scores(
        [[1, 3], [2, 3], [3, 3]], [[1.1, 3], [2, 2.9], [2.9, 3]], ["a", "b"]
    )
    assert per_target["b"]["r2"] is None
    assert overall["r2"] == pytest.approx(per_target["a"]["r2"])
    assert overall["mae"] == pytest.approx((per_target["a"]["mae"] + per_target["b"]["mae"]) / 2)
    overall_b = scores.overall_scores([[3], [3]], [[3], [2]], ["b"])[0]
    assert overall_b["r2"] is None and overall_b["mae"] == pytest.approx(
        0.5
    )  # no R² at all: undefined, not 0
    assert scores.overall_scores([[1], [1]], [[1], [2]], ["t"])[0]["r2"] is None
    assert scores.selection_value([[1], [1]], [[1], [2]], ["t"], None, "r2") is None


def test_sample_points_keeps_at_most_the_limit(scores):
    truth = [[float(k)] for k in range(100)]
    points = scores.sample_points(truth, truth, ["a"], limit=10)["a"]
    assert len(points) == 10 and points[0] == [0.0, 0.0] and points[-1] == [90.0, 90.0]


def _epoch(scores, small_error, big_error):
    """Validation scores of an epoch off by ``small_error`` (target of spread 1) and ``big_error`` (1000)."""
    truth = [[0.0, 0.0], [2.0, 2000.0]]
    predicted = [[small_error, big_error], [2.0 + small_error, 2000.0 + big_error]]
    return scores.evaluation(truth, predicted, ["age", "mass"], [1.0, 1000.0])


def test_with_several_targets_improving_the_small_one_changes_the_selection(scores):
    a, b = _epoch(scores, 0.5, 100.0), _epoch(scores, 0.1, 110.0)  # b: the small target much better
    assert a["rmse"] < b["rmse"]  # the mean in real units only sees the large target
    key = scores.selection_key("rmse", ["age", "mass"])
    assert key == "rmse_norm" and b[key] < a[key]
    assert a["rmse_norm"] == pytest.approx((0.5 + 0.1) / 2) and a["per_target"]["mass"][
        "nrmse"
    ] == pytest.approx(0.1)
    assert scores.selection_key("mae", ["age", "mass"]) == "mae_norm" and b["mae_norm"] < a["mae_norm"]


def test_with_one_target_or_r2_the_metric_itself_selects(scores):
    assert scores.selection_key("rmse", ["age"]) == "rmse" and scores.selection_key("mae", ["age"]) == "mae"
    assert scores.selection_key("r2", ["age", "mass"]) == "r2"
    one = scores.evaluation([[1.0], [3.0]], [[2.0], [3.0]], ["age"])
    assert one["rmse"] == pytest.approx(math.sqrt(0.5)) and one["rmse_norm"] == one["rmse"]  # spread 1
