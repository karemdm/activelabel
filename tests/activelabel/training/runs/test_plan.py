import json

import pytest
from training_fakes import finished, wait_for

from activelabel.datasets.store import DatasetStore
from activelabel.training.catalog.registry import get_model
from activelabel.training.runs import plan as plan_module
from activelabel.training.runs.config import MAX_GRID, WARN_GRID, RunConfig, validate
from activelabel.training.runs.plan import (
    OVERHEAD_SECONDS,
    RANGES,
    History,
    download_mb,
    estimate,
    factors,
    level,
    train_images,
)
from activelabel.training.runs.store import RunStore


def test_factors_follow_the_run_order_and_leave_out_single_values():
    body = {
        "models": ["resnet34", "resnet18", "nope"],
        "grid": {"lr": [0.1, 0.01], "batch_size": [8], "epochs": "x"},
        "fold": "all",
    }
    assert factors(body, 2) == [
        {"name": "model", "count": 3, "values": ["resnet18", "resnet34", "nope"]},
        {"name": "lr", "count": 2, "values": [0.1, 0.01]},
        {"name": "fold", "count": 2, "values": [0, 1]},
    ]
    assert factors({"models": ["resnet18"], "fold": 1}, 3) == []
    assert factors({"grid": ["lr"]}, 0) == [] and factors({}, 4)[0]["name"] == "fold"


@pytest.mark.parametrize(
    "count, expected",
    [(1, "ok"), (WARN_GRID - 1, "ok"), (WARN_GRID, "warn"), (MAX_GRID, "warn"), (51, "over")],
)
def test_level(count, expected):
    assert level(count) == expected


def test_download_counts_each_model_once_and_nothing_from_scratch():
    cfg = validate(
        RunConfig(
            dataset=1, model="", models=["resnet18", "resnet34"], mode="grid", grid={"lr": [0.1, 0.01]}
        ),
        "classification",
    )
    sizes = [get_model(m).as_dict()["file_mb"] for m in ("resnet18", "resnet34")]
    assert download_mb(cfg) == round(sum(sizes), 1)
    cfg.start = "scratch"
    assert download_mb(cfg) == 0.0
    cfg.grid["start"] = ["scratch", "transfer"]
    assert download_mb(cfg) == round(sum(sizes), 1)


def test_download_is_unknown_when_a_size_is(monkeypatch):
    cfg = RunConfig(dataset=1, model="resnet18")
    monkeypatch.setattr(plan_module, "get_model", lambda _i: None)
    assert plan_module.download_mb(cfg) is None


def test_train_images_of_a_hold_out_and_a_fold():
    assert train_images({"parts": {"train": ["a", "b", "c"]}}, None) == 3
    folds = {"folds": [["a"], ["b", "c"], ["d", "e", "f"]]}
    assert train_images(folds, 1) == 4 and train_images(folds, 9) == 5


def _finished_run(setup, **kw):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=1, model="resnet18", metric="accuracy", params={"epochs": 2}, **kw)
    n = store.create(config)["number"]
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    return store, n


def _set_seconds(store, n, child, seconds):
    folder = store.child_path(n, child) if child else store.path(n)
    lines = [json.loads(x) for x in (folder / "metrics.jsonl").read_text().splitlines()]
    text = "".join(json.dumps({**m, "seconds": seconds}) + "\n" for m in lines)
    (folder / "metrics.jsonl").write_text(text)


def test_estimate_from_the_same_model_and_from_similar_ones(setup):
    _, state, _ = setup
    store, n = _finished_run(setup)
    _set_seconds(store, n, None, 4.0)
    version = DatasetStore(state.store.dir(1)).read(1)
    images = train_images(version, None)
    history = History(state.store.dir(1))
    assert history.rates == {"resnet18": [4.0 / images]}
    child = RunConfig(dataset=1, model="resnet18", params={"epochs": 3})
    seconds = 3 * 4.0 + history.overhead
    assert estimate(history, [child, child], version) == {
        "seconds": round(2 * seconds),
        "seconds_low": round(2 * seconds * RANGES["history"][0]),
        "seconds_high": round(2 * seconds * RANGES["history"][1]),
        "basis": "history",
        "runs": 1,
    }
    bigger = RunConfig(dataset=1, model="resnet34", params={"epochs": 1, "image_size": 448})
    found = estimate(history, [bigger], version)
    scale = get_model("resnet34").params_m / get_model("resnet18").params_m
    assert found["basis"] == "similar" and found["seconds"] == round(4.0 * scale * 4 + history.overhead)
    assert estimate(history, [RunConfig(dataset=1, model="yolov8n")], version) is None
    assert estimate(history, [], version) is None


def test_the_time_outside_the_epochs_is_learned_from_the_finished_trainings(tmp_path):
    """#3643: a fixed 10 s made a training that took 118 s look like "less than 1 min"."""
    history = History(tmp_path)
    assert history.overhead == OVERHEAD_SECONDS
    epochs = [{"seconds": 4.0}, {"seconds": 6.0}]
    assert plan_module._overhead(epochs, 70.0) == 60.0
    assert (
        plan_module._overhead(epochs, 9.0) is None
    )  # the epochs alone took longer than the run: not timed right
    assert plan_module._overhead(epochs, None) is None
    assert (
        plan_module._overhead(epochs, 10_000.0) is None
    )  # a pause or a resume: it says nothing about the next one
    history.overheads = [60.0, 90.0, 70.0]
    assert history.overhead == 70.0


def test_estimate_reads_the_children_of_a_grid_and_skips_what_it_cannot_use(setup):
    _, state, _ = setup
    store, n = _finished_run(setup, mode="grid", grid={"score": [0.3, 0.9]})
    _set_seconds(store, n, "c1", 2.0)
    _set_seconds(store, n, "c2", 0)  # no time recorded: not used
    history = History(state.store.dir(1))
    assert len(history.rates["resnet18"]) == 1 and history.runs(["resnet50"]) == 1
    assert History(state.store.dir(2)).rates == {}


def test_a_random_search_counts_its_trials_and_shows_what_it_draws():
    """#968: the plan names the trials as a factor and lists the drawn combinations before queueing."""
    body = {"mode": "random", "search": {"trials": 3, "seed": 1, "space": {"lr": [0.1, 0.01, 0.001]}}}
    assert factors(body, 0) == [{"name": "trials", "count": 3, "values": []}]
    assert factors({**body, "search": {"trials": True}}, 0) == []
    cfg = validate(RunConfig(dataset=1, model="resnet18", **body), "classification")
    shown = plan_module.drawn(cfg)
    assert shown is not None and sorted(c["lr"] for c in shown) == [0.001, 0.01, 0.1]
    assert [c.params["lr"] for c in cfg.expand()] == [c["lr"] for c in shown]
    assert plan_module.drawn(validate(RunConfig(dataset=1, model="resnet18"), "classification")) is None
    scratch = {"trials": 2, "space": {"start": ["scratch"], "lr": [0.1, 0.01]}}
    assert (
        download_mb(
            validate(RunConfig(dataset=1, model="resnet18", mode="random", search=scratch), "classification")
        )
        == 0
    )
