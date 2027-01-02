"""replicas: mean and 95 % interval of the metrics of one configuration trained with several seeds (#965)."""

import math

import pytest

from activelabel.training.runs.replicas import mean_ci, summarize, t95


def test_t95_follows_the_table_then_the_normal_quantile():
    assert t95(1) == 12.706 and t95(4) == 2.776 and t95(30) == 2.042
    assert t95(31) == t95(1000) == 1.96


def test_mean_ci_of_several_values():
    out = mean_ci([0.70, 0.72, 0.74, 0.76, 0.78])
    sd = math.sqrt(0.001)  # sample deviation of the five values
    half = 2.776 * sd / math.sqrt(5)
    assert out["n"] == 5 and out["values"] == [0.70, 0.72, 0.74, 0.76, 0.78]
    assert out["mean"] == pytest.approx(0.74) and out["sd"] == pytest.approx(sd)
    assert out["low"] == pytest.approx(0.74 - half) and out["high"] == pytest.approx(0.74 + half)


def test_mean_ci_of_equal_values_has_no_width():
    out = mean_ci([0.5, 0.5])
    assert out["sd"] == 0.0 and out["low"] == out["high"] == pytest.approx(0.5)


@pytest.mark.parametrize("values, mean", [([], None), ([0.4], 0.4)])
def test_mean_ci_without_two_values_has_no_interval(values, mean):
    out = mean_ci(values)
    assert out["n"] == len(values) and out["mean"] == mean
    assert out["sd"] is None and out["low"] is None and out["high"] is None


def _entry(i, seed):
    return {"id": f"c{i}", "values": {"seed": seed}}


def test_summarize_takes_the_metrics_every_finished_seed_has():
    entries = [_entry(1, 7), _entry(2, 8), _entry(3, 9)]
    results = {
        "c1": {"val": {"accuracy": 0.8, "loss": 0.5, "per_class": {"a": 1}}, "test": {"accuracy": 0.7}},
        "c2": {"val": {"accuracy": 0.6, "loss": float("nan")}, "test": {"accuracy": 0.5}},
        "c3": None,  # failed
    }
    out = summarize(entries, results)
    assert out["seeds"] == [7, 8]
    assert list(out["val"]) == ["accuracy"] and out["val"]["accuracy"]["mean"] == pytest.approx(0.7)
    assert out["val"]["accuracy"]["values"] == [0.8, 0.6] and out["test"]["accuracy"]["n"] == 2


def test_summarize_averages_the_folds_of_each_seed():
    entries = [_entry(1, 1), _entry(2, 1), _entry(3, 2), _entry(4, 2)]
    results = {
        "c1": {"val": {"accuracy": 0.8}},
        "c2": {"val": {"accuracy": 0.6}},
        "c3": {"val": {"accuracy": 0.9}},
        "c4": {"val": {"accuracy": 0.7}},
    }
    out = summarize(entries, results)
    assert out["val"]["accuracy"]["values"] == pytest.approx([0.7, 0.8]) and out["test"] == {}


def test_summarize_drops_a_seed_part_missing_in_one_fold_and_handles_no_result():
    entries = [_entry(1, 1), _entry(2, 1)]
    out = summarize(entries, {"c1": {"val": {"accuracy": 0.8}}, "c2": {"test": {"accuracy": 0.6}}})
    assert out["val"] == {} and out["test"] == {}
    assert summarize(entries, {"c1": None, "c2": None}) == {
        "seeds": [],
        "incomplete": [],
        "val": {},
        "test": {},
    }


def test_a_seed_that_lost_a_fold_is_left_out_of_the_mean():
    """#4525: every seed's value averages the same folds."""
    entries = [_entry(1, 1), _entry(2, 1), _entry(3, 2), _entry(4, 2), _entry(5, 3), _entry(6, 3)]
    results = {f"c{i}": {"val": {"accuracy": 0.1 * i}} for i in (1, 2, 3, 5, 6)}  # seed 2 lost its fold c4
    out = summarize(entries, results)
    assert out["seeds"] == [1, 3] and out["incomplete"] == [2]
    assert out["val"]["accuracy"]["values"] == pytest.approx([0.15, 0.55])


def test_summarize_leaves_out_the_count_of_test_images():
    entries = [_entry(1, 1), _entry(2, 2)]
    results = {
        "c1": {"test": {"accuracy": 0.8, "images": 8}},
        "c2": {"test": {"accuracy": 0.6, "images": 8}},
    }
    assert list(summarize(entries, results)["test"]) == ["accuracy"]
