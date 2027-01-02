"""Tests of the creation and summary of training runs (``activelabel.web.core.training_runs``)."""

from pathlib import Path

import pytest
from api_client import make_client
from dataset_cases import balanced, build, plan

from activelabel.datasets import leak_recheck
from activelabel.datasets.leak_recheck import wait_for_checks
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.training.runs.store import RunStore
from activelabel.web.core.errors import status_of
from activelabel.web.core.training_runs import (
    _best_with_reading,
    _selected_by_norm,
    check_device,
    run_store,
    version_leak_alerts,
)
from activelabel.workspace.projects import ProjectNotFound


def test_the_run_store_of_a_missing_project_is_refused(tmp_path):
    _, state = make_client(tmp_path)
    with pytest.raises(ProjectNotFound) as error:
        run_store(state, 99)
    assert (status_of(error.value), error.value.code) == (404, "project_not_found")


def test_the_default_device_is_accepted(tmp_path):
    _, state = make_client(tmp_path)
    assert check_device(state, None) == "auto"


def test_a_run_learns_that_its_version_has_near_duplicates_in_the_test_part(tmp_path, monkeypatch):
    """A version made before the curation: once the hashes show shared images, the run is told (#2818).

    Reading the runs only reads the last saved report: the check is asked by the versions (#4525).
    """
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    runs = RunStore(pdir)
    assert version_leak_alerts(runs, 1) == []  # only identical copies were compared: none
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()})
    sizes = store.get(1)["sizes"]  # the versions ask for the check
    assert wait_for_checks(30)
    with monkeypatch.context() as no_worker:
        asked = []
        no_worker.setattr(leak_recheck._WORKER, "ask", lambda *args: asked.append(args))
        Manifest(pdir).update({i: {"phash": "f" * 16} for i in Manifest(pdir).ids()[:1]})
        version_leak_alerts(runs, 1)
        assert asked == []  # a GET of the runs starts no work
    with_test = sizes["test"] * (sizes["train"] + sizes["val"])
    alert = {"code": "test_leaks", "params": {"pairs": with_test, "version": 1}}
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in Manifest(pdir).ids()[:1]})
    assert version_leak_alerts(runs, 1) == [alert]
    assert version_leak_alerts(runs, 9) == []  # a version that does not exist


class _Results:
    """The run store as far as the list of runs reads it: the results of each run."""

    def __init__(self, results, folder="no-project/runs"):
        self._results = results
        self.dir = Path(folder)

    def results(self, number):
        return self._results


def test_an_old_regression_run_is_shown_by_its_normalized_error(tmp_path):
    """A mean RMSE over targets of different units is not the run's number: the normalized one is (#3262)."""
    results = {"selection": "rmse_norm", "val": {"rmse": 10.84, "rmse_norm": 1.114}}
    run = {"number": 1, "status": "done", "best": {"epoch": 1, "value": 10.84}}
    shown = _selected_by_norm(_Results(results), run, "rmse")
    assert (shown["selection"], shown["best"]) == ("rmse_norm", {"epoch": 1, "value": 1.114})
    assert _selected_by_norm(_Results(results), {**run, "selection": "rmse_norm"}, "rmse") == {
        **run,
        "selection": "rmse_norm",
    }
    assert _selected_by_norm(_Results(results), run, "r2") == run  # only a regression run is read for it
    assert _selected_by_norm(_Results({}), run, "rmse") == run
    assert (
        _selected_by_norm(_Results(results), {**run, "status": "running"}, "rmse")["best"]["value"] == 10.84
    )


def test_a_finished_run_gives_the_interval_and_n_of_its_best_result():
    """#4102: the list shows the value with its 95 % interval and n, and marks a value under the floor."""
    results = {"val": {"accuracy": 0.75, "confusion_matrix": [[3, 1], [1, 3]]}}
    run = {"number": 1, "status": "done", "best": {"epoch": 2, "value": 0.75}}
    best = _best_with_reading(_Results(results), run, "accuracy", 1)
    assert (best["epoch"], best["value"], best["n"], best["short"], best["interval"]) == (
        2,
        0.75,
        8,
        True,
        "wilson",
    )
    assert _best_with_reading(_Results(results), {**run, "children": ["a"]}, "accuracy", 1) == run["best"]
    assert _best_with_reading(_Results({}), run, "accuracy", 1) == run["best"]


def test_a_paused_run_reads_its_best_epoch_over_the_validation_images_of_its_version(tmp_path):
    """#4623: a run not finished has no results yet; its best value gets the interval and n of its version's
    validation part, so it reads as the finished runs beside it."""
    pdir, project = build(tmp_path, balanced(20))
    DatasetStore(pdir).create(plan(pdir, project))
    val = DatasetStore(pdir).get(1)["sizes"]["val"]
    run = {"number": 3, "status": "cancelled", "paused": True, "best": {"epoch": 6, "value": 0.75}}
    best = _best_with_reading(RunStore(pdir), run, "accuracy", 1)
    assert (best["epoch"], best["value"], best["n"], best["interval"]) == (6, 0.75, val, "wilson")
    assert 0 < best["low"] < 0.75 < best["high"] <= 1
    gone = _best_with_reading(RunStore(pdir), run, "accuracy", 9)  # a version deleted: the value without n
    assert (gone["n"], gone["low"], gone["interval"]) == (None, None, None)
