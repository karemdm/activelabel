"""The children of grid, all-folds and replica runs: training, failures, cancellation, ranking and weights."""

import json
from functools import partial

import pytest
from runner_cases import (  # noqa: F401  (pytest fixtures)
    child_weights,
    composite,
    detection_version,
    record_progress,
    resumable,
)
from training_fakes import finished, tmp_dirs, wait_for

from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.processes import worker_key
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore


def test_grid_search_ranks_and_keeps_best_weights(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2}, grid={"score": [0.3, 0.9, 0.5]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [c["id"] for c in run["children"]] == ["c1", "c2", "c3"] and run["trainings"] == 3
    assert [c["values"] for c in run["children"]] == [{"score": 0.3}, {"score": 0.9}, {"score": 0.5}]
    assert all(c["status"] == "done" and c["best"]["epoch"] == 2 for c in run["children"])
    assert isinstance(run["alerts"], list)  # the alerts are those of the best child (see quality.py)
    assert (
        run["best_child"] == "c2"
        and run["best"] == {"epoch": 2, "value": 0.9, "best_fold_value": 0.9, "fold_epoch": "best"}
        and run["current"] is None
    )
    results = store.results(n)
    assert [r["combo"] for r in results["ranking"]] == [2, 3, 1] and results["best_combo"] == 2
    assert results["ranking"][0]["rank"] == 1 and results["ranking"][0]["std"] is None
    assert (
        results["val"] == {"accuracy": 0.9} and results["metric"] == "accuracy" and "replicas" not in results
    )
    assert (store.path(n) / "best.pt").exists() and not (store.path(n) / "last.pt").exists()
    assert not list(store.path(n).glob("c*/*.pt"))
    assert [m["epoch"] for m in store.metrics(n)] == [1, 2] == [m["epoch"] for m in store.metrics(n, "c1")]
    assert store.child_config(n, "c3").params == {"epochs": 2, "score": 0.5}
    assert store.child_config(n, "c3").mode == "single" and store.results(n, "c1")["val"]["accuracy"] == 0.3
    log = (store.path(n) / "log.txt").read_text()
    assert "== c1: score=0.3 ==" in log and "== c3: score=0.5 ==" in log
    assert len(runner.environment.ensured) == 1
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    child = client.get(f"/api/projects/1/runs/{n}/children/c3").json()
    assert child["values"] == {"score": 0.5} and child["config"]["params"]["score"] == 0.5
    assert [m["epoch"] for m in child["metrics"]] == [1, 2] and child["results"]["val"]["accuracy"] == 0.5
    assert client.get(f"/api/projects/1/runs/{n}/children/c9").status_code == 404
    assert client.get(f"/api/projects/1/runs/{n}/children/cx").status_code == 404
    detail = client.get(f"/api/projects/1/runs/{n}").json()
    assert detail["results"]["best_child"] == "c2" and len(detail["metrics"]) == 2


def test_all_folds_with_grid_mean_and_std(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, dataset=2, fold="all", mode="grid", grid={"score": [0.8, 0.4]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [(c["combo"], c["fold"]) for c in run["children"]] == [(1, 0), (1, 1), (2, 0), (2, 1)]
    results = store.results(n)
    top = results["ranking"][0]
    assert top["combo"] == 1 and top["children"] == ["c1", "c2"] and results["folds"] == 2
    # the sample deviation of 0.8 and 0.81 (#1773): sqrt(2 * 0.005**2 / 1)
    assert top["mean"] == pytest.approx(0.805) and top["std"] == pytest.approx(0.00707107)
    assert run["best_child"] == "c2" and run["best"]["value"] == pytest.approx(0.805)
    assert run["best"]["std"] == pytest.approx(0.00707107) and "test_value" in run["best"]
    assert run["best"]["folds_done"] == 2 and run["best"]["folds"] == 2  # #1947
    folded = composite(state, dataset=2, fold="all")
    runner.enqueue(1, folded)
    run = wait_for(finished(store, folded))
    assert run["status"] == "done" and [c["fold"] for c in run["children"]] == [0, 1]
    assert run["children"][1]["values"] == {} and "fold 2" in (store.path(folded) / "log.txt").read_text()


def test_grid_child_failure(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["fail", "ok"]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and run["best_child"] == "c2"
    assert run["alerts"][0] == {"code": "failed_trainings", "params": {"failed": 1, "total": 2}}  # #1947
    assert run["children"][0]["status"] == "failed" and run["children"][0]["error"] == "boom"
    assert store.results(n)["ranking"][-1]["mean"] is None
    n = composite(state, mode="grid", grid={"fake": ["fail"], "epochs": [1, 2]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and "Every training" in run["error"] and "boom" in run["error"]


def test_cancel_grid(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["sleep"], "epochs": [1, 2]})
    runner.enqueue(1, n)
    wait_for(lambda: (store.path(n) / "c1" / "metrics.jsonl").exists() and store.metrics(n, "c1"))
    assert store.get(n)["current"] == "c1" and store.get(n)["epoch"] == 1
    assert client.get(f"/api/projects/1/runs/{n}").json()["metrics"][0]["epoch"] == 1  # live child
    assert client.post(f"/api/projects/1/runs/{n}/cancel").json()["status"] == "cancelled"
    assert [c["status"] for c in store.get(n)["children"]] == ["cancelled", "cancelled"]
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written


def _train_then_cancel(client, n, real_train, *args, **kwargs):
    """``_train`` after which the run is canceled: the first child ends normally, the next never starts."""
    real_train(*args, **kwargs)
    client.post(f"/api/projects/1/runs/{n}/cancel")


def _train_noting_weights(store, n, seen, real_train, *args, **kwargs):
    """``_train`` that notes the weights the children keep before each child trains."""
    seen.append(child_weights(store, n))
    real_train(*args, **kwargs)


def _train_then_cancel_at_two(client, n, calls, real_train, *args, **kwargs):
    """``_train`` that cancels the run once two children have finished."""
    calls.append(1)
    real_train(*args, **kwargs)
    if len(calls) == 2:  # c1 and c2 finished: cancel before c3
        client.post(f"/api/projects/1/runs/{n}/cancel")


def test_cancel_between_two_children(setup, monkeypatch):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["ok"], "epochs": [1, 2, 3]})
    monkeypatch.setattr(runner, "_train", partial(_train_then_cancel, client, n, runner._train))
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "cancelled"
    assert [c["status"] for c in run["children"]] == ["done", "cancelled", "cancelled"]
    wait_for(lambda: tmp_dirs(runner) == [])


def test_a_grid_downloads_the_pretrained_weights_once_for_all_its_children(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2, "download": 64}, grid={"score": [0.3, 0.9, 0.5]})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    run = wait_for(lambda: store.get(n) if store.get(n).get("downloads") else None)
    # one copy in the run's cache, not one per child (c1/torch/..., c2/torch/...)
    assert [f["name"] for f in run["downloads"]["files"]] == [
        "torch/hub/checkpoints/fake-backbone.pth",
        "yolo-fake.pt",
    ]
    assert run["downloads"]["bytes"] == 128 and run["downloads"]["deleted"] is True
    cwds = {json.loads((store.path(n) / c / "env.json").read_text())["cwd"] for c in ("c1", "c2", "c3")}
    assert len(cwds) == 1  # every child works in the run's temporary folder
    assert tmp_dirs(runner) == []


def test_the_children_of_a_grid_over_tile_sizes_record_their_tiles(setup):
    client, state, runner = setup
    version = detection_version(client, state)
    store = RunStore(state.store.dir(1))
    config = RunConfig(
        dataset=version,
        model="fasterrcnn_mobilenet_v3_large_fpn",
        mode="grid",
        grid={"tile_size": [0, 32]},
        metric="accuracy",  # what the fake worker reports, to rank the children
    )
    n = store.create(config)["number"]
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    first, second = run["children"]
    assert "tiling" not in first and second["tiling"]["size"] == 32


def test_a_grid_reports_its_epochs_over_every_child_to_the_queue(setup, monkeypatch):
    """The job's done/total are epochs of the whole run, never the steps of one epoch of one child."""
    _, state, runner = setup
    seen = record_progress(monkeypatch)
    store = RunStore(state.store.dir(1))
    # the fake trains 2 epochs: the child given 3 ends early and its third epoch leaves the total
    n = composite(state, mode="grid", grid={"epochs": [3, 2]})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == [(0, 5), (1, 5), (2, 5), (3, 4), (4, 4)]


@pytest.mark.parametrize(
    ("code", "statuses"),
    [
        ("weights_download_failed", ["failed", "skipped", "skipped"]),  # systematic: stops at the first
        ("boom_code", ["failed", "failed", "skipped"]),  # the first two fail the same way
        ("out_of_memory", ["failed", "failed", "failed"]),  # another child may fit: never stops
    ],
)
def test_a_failure_that_would_repeat_in_every_child_stops_the_grid(setup, code, statuses):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"fake": "fail", "code": code}, grid={"epochs": [1, 2, 3]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["error_code"] == code
    assert [c["status"] for c in run["children"]] == statuses
    stopped = "skipped" in statuses
    assert ("The grid stopped at" in run["error"]) is stopped
    assert run.get("stopped_at") == (f"c{statuses.index('skipped')}" if stopped else None)
    assert ("trainings not started" in (store.path(n) / "log.txt").read_text()) is stopped


def test_a_grid_keeps_only_the_weights_of_its_best_child_so_far(setup, monkeypatch):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2}, grid={"score": [0.3, 0.9, 0.5]})
    seen: list = []
    monkeypatch.setattr(runner, "_train", partial(_train_noting_weights, store, n, seen, runner._train))
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == [[], ["c1/best.pt", "c1/last.pt"], ["c2/best.pt", "c2/last.pt"]]
    assert child_weights(store, n) == [] and (store.path(n) / "best.pt").exists()


def test_the_folds_of_a_combination_keep_their_weights_until_it_closes(setup, monkeypatch):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, dataset=2, fold="all", mode="grid", grid={"score": [0.4, 0.8]})
    seen: list = []
    monkeypatch.setattr(runner, "_train", partial(_train_noting_weights, store, n, seen, runner._train))
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    # c2 closes combination 1: only its best fold (c2, score 0.41) keeps weights; c3 is in combination 2
    assert seen[2] == ["c2/best.pt", "c2/last.pt"]
    assert seen[3] == ["c2/best.pt", "c2/last.pt", "c3/best.pt", "c3/last.pt"]


def test_a_cancelled_grid_ranks_the_children_that_finished_and_keeps_the_best_weights(setup, monkeypatch):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2}, grid={"score": [0.3, 0.9, 0.5]})
    calls: list = []
    monkeypatch.setattr(runner, "_train", partial(_train_then_cancel_at_two, client, n, calls, runner._train))
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "cancelled"
    assert [c["status"] for c in run["children"]] == ["done", "done", "cancelled"]
    results = store.results(n)
    assert results["partial"] is True and results["best_child"] == "c2" and results["best_combo"] == 2
    assert [(r["combo"], r["closed"]) for r in results["ranking"]] == [(2, True), (1, True), (3, False)]
    assert run["best_child"] == "c2" and run["best"]["value"] == 0.9
    assert child_weights(store, n) == [] and (store.path(n) / "best.pt").exists()
    assert not (store.path(n) / "last.pt").exists()  # a grid never resumes: no checkpoint (#1934)
    assert client.post("/api/projects/1/models", json={"run": n}).status_code == 200  # its best child


def test_a_grid_cancelled_in_its_first_child_has_no_best_and_no_weights(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["sleep"], "epochs": [1, 2]})
    runner.enqueue(1, n)
    wait_for(lambda: (store.path(n) / "c1" / "metrics.jsonl").exists() and store.metrics(n, "c1"))
    client.post(f"/api/projects/1/runs/{n}/cancel")
    run = wait_for(finished(store, n))
    assert run["status"] == "cancelled" and run.get("best_child") is None
    results = store.results(n)
    assert results["partial"] is True and results["best_child"] is None
    assert child_weights(store, n) == [] and not (store.path(n) / "best.pt").exists()
    assert client.post("/api/projects/1/models", json={"run": n}).status_code == 400  # nothing finished


def test_a_grid_over_models_trains_each_child_with_its_model(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    grid = {"score": [0.3, 0.9]}
    n = composite(state, models=["resnet18", "resnet34"], mode="grid", params={"epochs": 2}, grid=grid)
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [(c["model"], c["values"]) for c in run["children"]] == [
        ("resnet18", {"model": "resnet18", "score": 0.3}),
        ("resnet34", {"model": "resnet34", "score": 0.3}),
        ("resnet18", {"model": "resnet18", "score": 0.9}),
        ("resnet34", {"model": "resnet34", "score": 0.9}),
    ]
    assert [c["combo"] for c in run["children"]] == [1, 2, 3, 4] and run["trainings"] == 4
    assert [store.child_config(n, f"c{k}").model for k in (1, 2)] == ["resnet18", "resnet34"]
    ranking = store.results(n)["ranking"]
    assert [(r["combo"], r["model"], r["params_m"]) for r in ranking[:2]] == [
        (3, "resnet18", 11.7),
        (4, "resnet34", 21.8),
    ]
    assert run["best_child"] == "c3" and len(runner.environment.ensured) == 1
    log = (store.path(n) / "log.txt").read_text()
    assert "== c2: model=resnet34, score=0.3 ==" in log
    detail = client.get(f"/api/projects/1/runs/{n}").json()
    assert detail["models"] == ["resnet18", "resnet34"] and detail["config"]["models"] == [
        "resnet18",
        "resnet34",
    ]
    assert client.get("/api/projects/1/runs").json()["runs"][0]["models"] == ["resnet18", "resnet34"]
    card = ModelStore(state.store.dir(1)).save_run(n)
    assert card["model"] == "resnet18" and card["child"] == "c3"


def test_a_grid_runs_each_model_with_its_own_worker_and_installs_every_package_once(setup):
    _, state, runner = setup
    script = runner._scripts("classification")
    kinds = []
    runner._scripts = lambda kind: kinds.append(kind) or script
    store = RunStore(state.store.dir(1))
    n = composite(state, models=["resnet18", "efficientnet_b0"], mode="grid", params={"epochs": 1})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert sorted(set(kinds)) == sorted({worker_key(get_model(m)) for m in ("resnet18", "efficientnet_b0")})
    packages = runner.environment.ensured[0]
    assert len(packages) == len(set(packages))
    for model in ("resnet18", "efficientnet_b0"):
        assert set(get_model(model).packages) <= set(packages)


def test_a_grid_whose_model_left_the_catalogue_fails(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, models=["resnet18", "gone-model"], mode="grid", params={"epochs": 1})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and "gone-model" in run["error"]


def test_replicas_keep_the_best_seed_and_summarise_every_seed(setup):
    """#965: one combination of three seeds; its mean and 95 % interval are in the run's results."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="replicas", params={"epochs": 1, "score": 0.6}, grid={"seed": [4, 5, 6]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [c["combo"] for c in run["children"]] == [1, 1, 1] and run["best_child"] in ("c1", "c2", "c3")
    results = store.results(n)
    assert results["replicas"]["seeds"] == [4, 5, 6] and len(results["ranking"]) == 1
    accuracy = results["replicas"]["val"]["accuracy"]
    assert (
        accuracy["n"] == 3 and accuracy["mean"] == pytest.approx(0.6) and accuracy["sd"] == pytest.approx(0.0)
    )
    assert (store.path(n) / "best.pt").exists() and not list(store.path(n).glob("c*/*.pt"))


def _grid_with_a_failed_then_a_cut_child(state, runner):
    """A grid of two trainings as a restart leaves it: c1 failed with an error, c2 cut after its epoch 2."""
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"score": [0.3, 0.9]})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    c2 = store.path(n) / "c2"
    (c2 / "last.pt").write_text(json.dumps({"epoch": 2}))
    rows = (c2 / "metrics.jsonl").read_text().splitlines()
    (c2 / "metrics.jsonl").write_text("\n".join(rows[:2]) + "\n")
    store.update_child(n, 0, status="failed", error="boom", error_code="worker_failed")
    store.update_child(n, 1, status="running", checkpoint_epoch=2, epoch=2, finished=None)
    store.update(n, status="running")
    return store, n


def _epochs_of(store, n, cid):
    rows = (store.path(n) / cid / "metrics.jsonl").read_text().splitlines()
    return [json.loads(r)["epoch"] for r in rows]


def test_a_resumed_grid_keeps_the_checkpoint_of_the_cut_child_while_another_trains(resumable):
    """#4310: c1 trains again first; the last.pt of the cut c2 stays, so c2 goes on from its epoch 2."""
    _, state, runner = resumable
    store, n = _grid_with_a_failed_then_a_cut_child(state, runner)
    runner.recover({}, auto=True)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [c["status"] for c in run["children"]] == ["done", "done"]
    assert "resumed after epoch 2" in (store.path(n) / "log.txt").read_text()
    assert _epochs_of(store, n, "c2") == [1, 2, 3]


def test_a_cut_child_that_starts_anew_drops_its_old_epochs(resumable):
    """#4310: without its last.pt the cut child trains from the start, with no line of the old training."""
    _, state, runner = resumable
    store, n = _grid_with_a_failed_then_a_cut_child(state, runner)
    (store.path(n) / "c2" / "last.pt").unlink()
    (store.path(n) / "c1" / "metrics.jsonl").write_text('{"epoch": 1}\n')
    runner.recover({}, auto=True)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert _epochs_of(store, n, "c1") == [1, 2, 3] and _epochs_of(store, n, "c2") == [1, 2, 3]
    assert run["children"][1]["checkpoint_epoch"] == 3
