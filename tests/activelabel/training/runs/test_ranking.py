"""ranking"""

import math
import os

import pytest
from runner_cases import Reports

from activelabel.training.runs import ranking as runs_ranking
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.ranking import EpochClock, child_entry, drop_metrics_after, rank_children


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_a_metric_that_is_not_a_number_ranks_last_and_is_never_the_best(bad):
    """#732: a NaN (``json.loads`` reads it) or an infinite value never becomes the best child."""
    entries = [{"id": f"c{i}", "combo": i, "fold": None, "values": {"lr": i}} for i in (1, 2, 3)]
    results = {
        "c1": {"val": {"accuracy": 0.4}},
        "c2": {"val": {"accuracy": bad}},
        "c3": {"val": {"accuracy": 0.7}},
    }
    for metric, order in (("accuracy", [3, 1, 2]), ("rmse", [1, 3, 2])):
        rows = rank_children(
            entries, {k: {"val": {metric: v["val"]["accuracy"]}} for k, v in results.items()}, metric, 1
        )
        assert [r["combo"] for r in rows["ranking"]] == order
        last = rows["ranking"][-1]
        assert last["mean"] is None and last["std"] is None and last["scores"] == {} and not last["complete"]
        assert rows["best_child"] != "c2" and math.isfinite(rows["best_value"])
    alone = rank_children(entries[1:2], {"c2": results["c2"]}, "accuracy", 1)
    assert alone["best_child"] is None and alone["best_value"] is None


def test_epoch_clock_leaves_out_the_epochs_a_resumed_training_does_not_train_again():
    clock, progress = EpochClock(10), Reports()
    clock.report(progress)
    clock.resumed(progress, 4)  # the checkpoint holds epoch 4: 6 epochs are left to train
    clock.epoch(progress, 5)
    clock.epoch(progress, 6)
    clock.ended(10)
    clock.report(progress)
    assert progress.seen == [(0, 10), (0, 6), (1, 6), (2, 6), (2, 2)]
    assert progress.params == {"kept_epochs": 4}  # #4616: the Activity adds them to the progress it shows


def test_stops_grid_rules():
    first = {"status": "failed", "error_code": "x"}
    assert runs_ranking.stops_grid({"error_code": ""}, False, [])  # the preparation failed
    assert not runs_ranking.stops_grid({"error_code": ""}, True, [first])
    assert not runs_ranking.stops_grid({"error_code": "x"}, True, [])  # never on one failure alone
    assert runs_ranking.stops_grid({"error_code": "x"}, True, [first])
    assert not runs_ranking.stops_grid({"error_code": "x"}, True, [{"status": "done"}])
    assert not runs_ranking.stops_grid({"error_code": "x"}, True, [first, first])  # only the first two


def test_only_a_closed_combination_can_be_the_best():
    entries = [
        {"id": "c1", "combo": 1, "fold": 0, "status": "done"},
        {"id": "c2", "combo": 1, "fold": 1, "status": "cancelled"},
        {"id": "c3", "combo": 2, "fold": 0, "status": "done"},
        {"id": "c4", "combo": 2, "fold": 1, "status": "failed"},
    ]
    results = {"c1": {"val": {"accuracy": 0.9}}, "c3": {"val": {"accuracy": 0.5}}}
    summary = rank_children(entries, results, "accuracy", 2)
    assert [(r["combo"], r["closed"]) for r in summary["ranking"]] == [(2, True), (1, False)]
    assert summary["best_child"] == "c3"
    alone = rank_children(entries[:2], results, "accuracy", 2)
    assert alone["best_child"] is None and alone["ranking"][0]["mean"] == 0.9


def test_a_grid_with_several_regression_targets_ranks_by_the_normalised_error():
    """#885: the large target no longer decides alone; #2598: the run's value is that normalized error."""
    entries = [{"id": f"c{i}", "combo": i, "fold": None, "values": {"lr": i}} for i in (1, 2)]
    results = {
        "c1": {"selection": "rmse_norm", "val": {"rmse": 50.25, "rmse_norm": 0.3}},
        "c2": {"selection": "rmse_norm", "val": {"rmse": 55.05, "rmse_norm": 0.105}},
    }
    rows = rank_children(entries, results, "rmse", 1)
    assert rows["selection"] == "rmse_norm" and rows["best_child"] == "c2"
    assert [r["combo"] for r in rows["ranking"]] == [2, 1] and rows["ranking"][0]["mean"] == 0.105
    assert rows["best_value"] == 0.105 and rows["best_fold_value"] == 0.105
    old = {k: {"val": {"rmse": v["val"]["rmse"]}} for k, v in results.items()}  # a run before #885
    before = rank_children(entries, old, "rmse", 1)
    assert before["selection"] == "rmse" and before["best_child"] == "c1" and before["best_value"] == 50.25


def test_the_replicas_of_a_run_are_one_combination_ranked_by_their_mean():
    """#965: the seeds are one combination; its mean is the run's value, the best seed keeps weights."""
    config = RunConfig(dataset=1, model="resnet18", mode="replicas", grid={"seed": [1, 2, 3]})
    entries = [child_entry(config, child, i, 1) for i, child in enumerate(config.children(0))]
    entries = [{**e, "status": "done"} for e in entries]
    assert [e["combo"] for e in entries] == [1, 1, 1]
    assert [e["values"] for e in entries] == [{"seed": 1}, {"seed": 2}, {"seed": 3}]
    results = {e["id"]: {"val": {"accuracy": v}} for e, v in zip(entries, (0.6, 0.9, 0.75), strict=True)}
    summary = rank_children(entries, results, "accuracy", 1)
    assert summary["best_child"] == "c2" and summary["best_value"] == pytest.approx(0.75)
    assert len(summary["ranking"]) == 1 and summary["ranking"][0]["children"] == ["c1", "c2", "c3"]


def test_a_k_fold_run_gives_the_test_mean_and_the_sample_deviation():
    """#1773: the five folds of the issue, validation 0.8 and test 0.5, with the sample deviation (n - 1)."""
    entries = [{"id": f"c{i}", "combo": 1, "fold": i - 1, "status": "done"} for i in range(1, 6)]
    pairs = [(0.75, 0.75), (0.75, 0.0), (0.75, 0.25), (1.0, 0.75), (0.75, 0.75)]
    results = {
        f"c{i}": {"val": {"accuracy": v}, "test": {"accuracy": t}} for i, (v, t) in enumerate(pairs, 1)
    }
    summary = rank_children(entries, results, "accuracy", 5)
    row = summary["ranking"][0]
    assert row["mean"] == pytest.approx(0.8) and row["std"] == pytest.approx(math.sqrt(0.05 / 4))
    assert row["test_scores"] == {"c1": 0.75, "c2": 0.0, "c3": 0.25, "c4": 0.75, "c5": 0.75}
    assert row["test_mean"] == pytest.approx(0.5) and row["test_std"] == pytest.approx(math.sqrt(0.5 / 4))
    assert summary["best_child"] == "c4" and summary["best_fold_value"] == 1.0
    assert summary["best_test_value"] == pytest.approx(0.5) and summary["best_std"] == pytest.approx(
        0.1118034
    )
    alone = rank_children(entries[:1], {"c1": {"val": {"accuracy": 0.7}}}, "accuracy", 1)
    assert alone["ranking"][0]["std"] is None and alone["best_test_value"] is None


def test_folds_that_failed_leave_the_mean_and_the_deviation_of_those_that_finished():
    """#1947: 4 of 5 folds failed; the mean is the one fold's value, with no deviation and the count."""
    entries = [{"id": f"c{i}", "combo": 1, "fold": i - 1, "status": "failed"} for i in range(1, 6)]
    entries[1]["status"] = "done"
    results = {"c2": {"val": {"accuracy": 0.417}, "test": {"accuracy": 0.455}}}
    summary = rank_children(entries, results, "accuracy", 5)
    row = summary["ranking"][0]
    assert row["mean"] == pytest.approx(0.417) and row["std"] is None and row["test_std"] is None
    assert row["finished"] == 1 and row["failed"] == 4 and not row["complete"] and row["closed"]
    assert summary["best_value"] == pytest.approx(0.417) and summary["best_std"] is None
    assert summary["best_count"] == 1 and summary["trainings"] == 5 and summary["failed"] == 4
    two = rank_children(entries, {**results, "c4": {"val": {"accuracy": 0.517}}}, "accuracy", 5)
    assert two["best_count"] == 2 and two["best_std"] == pytest.approx(math.sqrt(0.005))


def _replace_fails(*_args: object) -> None:
    raise OSError("disk gone")


def test_drop_metrics_after_keeps_the_earlier_epochs(tmp_path):
    path = tmp_path / "metrics.jsonl"
    path.write_text('{"epoch": 1}\n{"epoch": 2}\nnot json\n{"epoch": 3}\n', encoding="utf-8")
    drop_metrics_after(path, 2)
    assert path.read_text(encoding="utf-8") == '{"epoch": 1}\n{"epoch": 2}\n'
    drop_metrics_after(tmp_path / "missing.jsonl", 1)  # nothing to do
    assert not (tmp_path / "missing.jsonl").exists()


def test_drop_metrics_after_keeps_the_old_file_when_the_write_fails(tmp_path, monkeypatch):
    path = tmp_path / "metrics.jsonl"
    old = '{"epoch": 1}\n{"epoch": 2}\n'
    path.write_text(old, encoding="utf-8")

    monkeypatch.setattr(os, "replace", _replace_fails)  # a crash between the write and the rename
    with pytest.raises(OSError):
        drop_metrics_after(path, 1)
    assert path.read_text(encoding="utf-8") == old
    assert [p.name for p in tmp_path.iterdir()] == ["metrics.jsonl"]  # no temporary file left behind


def test_the_folds_of_a_regression_give_validation_and_test_in_the_same_normalized_error():
    """#2598: a K-fold run shown as Normalized RMSE has no value in the units of the targets."""
    entries = [{"id": f"c{i}", "combo": 1, "fold": i - 1, "values": {}} for i in (1, 2)]
    results = {
        f"c{i}": {
            "selection": "rmse_norm",
            "val": {"rmse": 5.0 * i, "rmse_norm": 0.5 * i},
            "test": {"rmse": 12.0, "rmse_norm": 1.2},
        }
        for i in (1, 2)
    }
    rows = rank_children(entries, results, "rmse", 2)
    assert rows["best_value"] == pytest.approx(0.75) and rows["best_fold_value"] == 0.5
    assert rows["best_test_value"] == pytest.approx(1.2) and rows["ranking"][0]["test_scores"] == {
        "c1": 1.2,
        "c2": 1.2,
    }
