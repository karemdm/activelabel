import hashlib
import json
import textwrap
from functools import partial, partialmethod

import pytest
from runner_cases import FAKE_EXPORT_PARTIAL, composite, new_run, save_model
from training_fakes import FAKE_WORKER, FakeEnv, finished, settled, tmp_dirs, wait_for

from activelabel.datasets.store import DatasetStore
from activelabel.training.catalog import types
from activelabel.training.models import store as store_module
from activelabel.training.models.own_models import new_card
from activelabel.training.models.store import (
    ModelError,
    ModelNotFound,
    ModelStore,
    export_formats,
    normalised_regression,
    suggested_thresholds,
    with_normalised_parts,
)
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.runs.store import RunStore

FAKE_EXPORT = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path

    spec = json.loads(Path(sys.argv[1]).read_text())
    (Path(spec["checkpoint"]).parent / "export_spec.json").write_text(json.dumps(spec))
    if spec["build"]["params"].get("fake_export") == "fail":
        print(json.dumps({"event": "error", "message": "no onnx"}), flush=True)
        sys.exit(1)
    Path(spec["output"]).write_bytes(b"onnx" * 10)
    print(json.dumps({"event": "done", "results": {"size": 40, "opset": 17}}), flush=True)
    """
)


@pytest.fixture
def models(setup, tmp_path):
    client, state, runner = setup
    (tmp_path / "export_onnx.py").write_text(FAKE_EXPORT)
    return client, state, runner


def finished_run(state, runner, model="resnet18", **params):
    store = RunStore(state.store.dir(1))
    n = store.create(RunConfig(dataset=1, model=model, params={"epochs": 2, **params}, metric="accuracy"))
    runner.enqueue(1, n["number"])
    wait_for(lambda: store.get(n["number"])["status"] == "done")
    return n["number"]


def export_state(client, n):
    return client.get(f"/api/projects/1/models/{n}").json()["exports"].get("onnx", {})


def test_save_list_current_and_delete(models):
    client, state, runner = models
    first = finished_run(state, runner)
    runs = RunStore(state.store.dir(1))
    assert (runs.path(first) / "best.pt").exists() and not (runs.path(first) / "last.pt").exists()
    resp = client.post("/api/projects/1/models", json={"run": first, "note": " baseline "})
    assert resp.status_code == 200, resp.text
    card = resp.json()
    assert card["number"] == 1 and card["current"] and card["note"] == "baseline"
    # the app that trained it (#2830)
    assert card["activelabel_version"] == runs.get(first)["activelabel_version"]
    assert card["run"] == first and card["model"] == "resnet18" and card["metric"] == "accuracy"
    assert card["classes"] == ["a", "b"] and card["dataset"] == 1 and card["size"] > 0
    assert card["value"] == 1.0 and card["task_kind"] == "classification"
    weights = ModelStore(state.store.dir(1)).path(1) / "best.pt"
    assert card["sha256"] == hashlib.sha256(weights.read_bytes()).hexdigest()  # of the moved file
    assert (weights.parent / "environment.txt").read_bytes() == (
        runs.path(first) / "environment.txt"
    ).read_bytes()
    assert card["resize"] == "stretch" and runs.get(first)["resize"] == "stretch"  # the policy is recorded
    assert not (runs.path(first) / "last.pt").exists() and not (runs.path(first) / "best.pt").exists()
    assert (ModelStore(state.store.dir(1)).path(1) / "best.pt").exists()  # the weights exist once
    again = client.post("/api/projects/1/models", json={"run": first})
    assert again.status_code == 400 and "m1" in again.json()["detail"]
    assert client.post("/api/projects/1/models", json={"run": 99}).status_code == 404
    queued = runs.create(RunConfig(dataset=1, model="resnet18"))["number"]
    assert client.post("/api/projects/1/models", json={"run": queued}).status_code == 400

    second = finished_run(state, runner, score=0.7)
    assert client.post("/api/projects/1/models", json={"run": second}).json()["current"] is False
    listed = client.get("/api/projects/1/models").json()
    assert [m["number"] for m in listed["models"]] == [2, 1] and listed["current"] == 1
    assert listed["models"][0]["results"]["val"]["accuracy"] == 0.7
    run_list = client.get("/api/projects/1/runs").json()["runs"]
    assert {r["number"]: r["model_number"] for r in run_list} == {second: 2, queued: None, first: 1}

    assert client.patch("/api/projects/1/models/2", json={"current": True, "note": "better"}).json()[
        "current"
    ]
    assert client.get("/api/projects/1/models/1").json()["current"] is False
    assert client.get("/api/projects/1/models/2").json()["note"] == "better"
    client.patch("/api/projects/1/models/1", json={"current": False})  # not current: nothing changes
    assert client.get("/api/projects/1/models").json()["current"] == 2
    assert client.patch("/api/projects/1/models/9", json={"note": "x"}).status_code == 404

    pt = client.get("/api/projects/1/models/1/download/pytorch")
    assert (
        pt.status_code == 200
        and pt.content == (ModelStore(state.store.dir(1)).path(1) / "best.pt").read_bytes()
    )
    assert 'filename="P-m1-resnet18.pt"' in pt.headers["content-disposition"]
    assert client.get("/api/projects/1/models/1/download/onnx").status_code == 404
    assert client.get("/api/projects/1/models/1/download/other").status_code == 404

    assert client.request("DELETE", "/api/projects/1/models/2", json={}).status_code == 400
    assert client.request("DELETE", "/api/projects/1/models/2", json={"confirm": True}).json() == {
        "deleted": True
    }
    assert client.get("/api/projects/1/models").json()["current"] is None
    assert client.get("/api/projects/1/models/2").status_code == 404
    third = finished_run(state, runner)
    assert client.post("/api/projects/1/models", json={"run": third}).json()["number"] == 3  # never reused


def test_a_saved_yolo_run_becomes_the_current_model_like_any_other(models):
    """A YOLO model predicts here, so the first one saved is the current model."""
    client, state, runner = models
    yolo = client.post("/api/projects/1/models", json={"run": finished_run(state, runner, "yolo26n-cls")})
    assert yolo.json()["current"] is True and "can_predict" not in yolo.json()


def test_export_onnx(models):
    client, state, runner = models
    run = finished_run(state, runner)
    client.post("/api/projects/1/models", json={"run": run})
    resp = client.post("/api/projects/1/models/1/export", json={"format": "onnx"})
    assert resp.status_code == 200 and resp.json()["exports"]["onnx"]["status"] in (
        "queued",
        "running",
        "done",
    )
    done = wait_for(lambda: (e := export_state(client, 1)).get("status") == "done" and e)
    assert done["size"] == 40 and done["opset"] == 17 and done["error"] == ""
    assert done["sha256"] == hashlib.sha256(b"onnx" * 10).hexdigest()
    assert "onnx" in runner.environment.ensured[-1] and "torch" in runner.environment.ensured[-1]
    folder = ModelStore(state.store.dir(1)).path(1)
    spec = json.loads((folder / "export_spec.json").read_text())
    assert spec["worker"] == "fake_worker" and spec["task"] == "classification"
    assert spec["build"]["classes"] == ["a", "b"] and spec["build"]["params"]["epochs"] == 2
    assert spec["output"].endswith("model.onnx") and (folder / "export.log").exists()
    onnx = client.get("/api/projects/1/models/1/download/onnx")
    assert onnx.status_code == 200 and onnx.content == b"onnx" * 10
    assert 'filename="P-m1-resnet18.onnx"' in onnx.headers["content-disposition"]
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    assert client.post("/api/projects/1/models/1/export", json={"format": "tflite"}).status_code == 400
    assert client.post("/api/projects/1/models/7/export", json={"format": "onnx"}).status_code == 404


def test_export_failure_and_recover(models):
    client, state, runner = models
    run = finished_run(state, runner, fake_export="fail")
    client.post("/api/projects/1/models", json={"run": run})
    client.post("/api/projects/1/models/1/export", json={"format": "onnx"})
    failed = wait_for(lambda: (e := export_state(client, 1)).get("status") == "failed" and e)
    assert failed["error"] == "no onnx"
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    store = ModelStore(state.store.dir(1))
    store.set_export(1, "onnx", status="running")
    assert client.request("DELETE", "/api/projects/1/models/1", json={"confirm": True}).status_code == 409
    fresh = TrainingRunner(
        runner.workspace, state.store.dir, lambda: [1], environment=FakeEnv(runner.workspace)
    )
    fresh.recover()
    fresh.shutdown()
    assert export_state(client, 1)["status"] == "failed" and export_state(client, 1)["error"] == "interrupted"


def test_torchscript_export_and_the_formats_on_the_card(models):
    client, state, runner = models
    run = finished_run(state, runner)
    card = client.post("/api/projects/1/models", json={"run": run}).json()
    assert card["export_formats"] == ["onnx", "torchscript"]
    assert client.get("/api/projects/1/models").json()["models"][0]["export_formats"] == [
        "onnx",
        "torchscript",
    ]
    before = len(runner.environment.ensured)
    client.post("/api/projects/1/models/1/export", json={"format": "torchscript"})
    done = wait_for(
        lambda: (
            (e := client.get("/api/projects/1/models/1").json()["exports"].get("torchscript", {})).get(
                "status"
            )
            == "done"
            and e
        )
    )
    assert done["size"] == 40
    assert "onnx" not in runner.environment.ensured[before]  # TorchScript needs only PyTorch
    folder = ModelStore(state.store.dir(1)).path(1)
    spec = json.loads((folder / "export_spec.json").read_text())
    assert spec["format"] == "torchscript" and spec["output"].endswith("model.torchscript")
    download = client.get("/api/projects/1/models/1/download/torchscript")
    assert (
        download.status_code == 200
        and 'filename="P-m1-resnet18.torchscript"' in download.headers["content-disposition"]
    )


def test_detection_and_regression_models_export_and_other_kinds_are_refused(models, monkeypatch):
    client, state, runner = models
    run = finished_run(state, runner)
    client.post("/api/projects/1/models", json={"run": run})
    store = ModelStore(state.store.dir(1))
    store.update(1, model="maskrcnn_resnet50_fpn")
    assert client.get("/api/projects/1/models/1").json()["export_formats"] == ["onnx", "torchscript"]
    client.post("/api/projects/1/models/1/export", json={"format": "onnx"})
    wait_for(lambda: export_state(client, 1).get("status") == "done")
    spec = json.loads((store.path(1) / "export_spec.json").read_text())
    assert spec["task"] == "instance" and spec["build"]["model"] == "maskrcnn_resnet50_fpn"

    store.update(1, model="reg_resnet18")
    assert client.get("/api/projects/1/models/1").json()["export_formats"] == ["onnx", "torchscript"]
    monkeypatch.setattr(types, "EXPORT_KINDS", ("classification",))  # a kind with no export
    assert client.get("/api/projects/1/models/1").json()["export_formats"] == []
    before = len(runner.environment.ensured)
    resp = client.post("/api/projects/1/models/1/export", json={"format": "onnx"})
    assert resp.status_code == 400 and resp.json()["code"] == "export_not_available"
    assert resp.json()["params"] == {"format": "onnx"}
    assert len(runner.environment.ensured) == before  # nothing queued, nothing installed


def test_an_export_whose_model_became_unexportable_fails_in_its_job(models, monkeypatch):
    client, state, runner = models
    run = finished_run(state, runner)
    client.post("/api/projects/1/models", json={"run": run})
    store = ModelStore(state.store.dir(1))
    store.set_export(1, "onnx", status="queued")
    store.update(1, model="reg_resnet18")  # changed while the export waited
    monkeypatch.setattr(types, "EXPORT_KINDS", ("classification",))  # to a kind with no export
    before = len(runner.environment.ensured)
    runner._export(1, 1, "onnx", NoProgress())
    failed = export_state(client, 1)
    assert (
        failed["status"] == "failed"
        and "is not supported" in failed["error"]
        and "PyTorch" in failed["error"]
    )
    assert len(runner.environment.ensured) == before  # nothing installed


class NoProgress:
    """A job progress handle that is never canceled."""

    def check(self) -> None:
        """Never raises."""


def test_fake_worker_is_shared():
    assert "best.pt" in FAKE_WORKER


def _listed_run(client, run):
    """The run ``run`` as the run list shows it."""
    return {r["number"]: r for r in client.get("/api/projects/1/runs").json()["runs"]}[run]


def test_the_run_list_says_whether_each_run_still_has_its_weights(models):
    client, state, runner = models
    run = finished_run(state, runner)

    listed = partial(_listed_run, client, run)
    assert listed()["has_weights"] is True
    assert client.post("/api/projects/1/models", json={"run": run}).status_code == 200
    assert listed()["has_weights"] is False  # the weights moved to the model
    client.request("DELETE", "/api/projects/1/models/1", json={"confirm": True})
    assert listed()["has_weights"] is False  # and went with it when the model was deleted


def test_the_card_keeps_the_thresholds_the_validation_suggested(models):
    client, state, runner = models
    n = finished_run(state, runner)
    results_file = RunStore(state.store.dir(1)).path(n) / "results.json"
    results = json.loads(results_file.read_text(encoding="utf-8"))
    results["val"] = {**results["val"], "suggested_threshold": 0.37, "suggested_thresholds": {"a": 0.4}}
    results_file.write_text(json.dumps(results), encoding="utf-8")
    card = client.post("/api/projects/1/models", json={"run": n}).json()
    assert (card["suggested_threshold"], card["suggested_thresholds"]) == (0.37, {"a": 0.4})


def test_suggested_thresholds_skip_what_is_not_a_number():
    assert suggested_thresholds({}) == {} and suggested_thresholds({"val": None}) == {}
    val = {"suggested_threshold": True, "suggested_thresholds": {"a": 0.5, "b": None, "c": float("inf")}}
    assert suggested_thresholds({"val": val}) == {"suggested_thresholds": {"a": 0.5}}


def staged_files(tmp_path):
    """A staging folder with the weights of an own model."""
    staged = tmp_path / "staged"
    staged.mkdir()
    (staged / "weights.safetensors").write_bytes(b"w" * 12)
    return staged


def own_card_of(file="weights.safetensors", **fields):
    return new_card({"format": "checkpoint", "file": file, **fields}, {"label": "Mine"})


def test_an_own_model_takes_the_next_number_of_the_trained_and_public_ones(models):
    client, state, runner = models
    first = finished_run(state, runner)
    assert client.post("/api/projects/1/models", json={"run": first}).json()["number"] == 1
    store = ModelStore(state.store.dir(1))
    second = store.add_own(own_card_of(), None)
    assert second["number"] == 2 and second["source"] == "own" and second["current"] is False
    store.delete(2)
    assert store.add_own(own_card_of(), None)["number"] == 3  # numbers are never reused


def test_adding_an_own_model_moves_the_staged_files_and_measures_them(tmp_path):
    store = ModelStore(tmp_path / "project")
    staged = staged_files(tmp_path)
    (staged / "hf").mkdir()
    (staged / "hf" / "config.json").write_bytes(b"{}")
    card = store.add_own(own_card_of(), staged)
    assert card["size"] == 14 and card["created"] and card["label"] == "Mine"
    assert (store.path(1) / "weights.safetensors").read_bytes() == b"w" * 12
    assert (store.path(1) / "hf" / "config.json").exists() and list(staged.iterdir()) == []


def test_an_own_model_without_files_has_no_size(tmp_path):
    card = ModelStore(tmp_path / "project").add_own(new_card({"format": "hf", "hub": "org/m"}, {}), None)
    assert card["size"] is None and card["hub"] == "org/m"


def test_the_first_model_of_a_project_becomes_the_current_one_even_an_own_model(tmp_path):
    store = ModelStore(tmp_path / "project")
    assert store.add_own(own_card_of(), None)["current"] is True
    assert store.add_own(own_card_of(), None)["current"] is False and store.current() == 1


def test_4162_making_a_model_current_writes_no_suggestion_so_none_of_two_versions_can_mix(tmp_path):
    """CL #5200: there, a cancelled "make mN current" left suggestions of two versions. Here making a model
    current only marks it: it starts no job and leaves every suggestion as it is (a pre-annotation is a run
    of its own, with its model on each suggestion)."""
    project_dir = tmp_path / "project"
    store = ModelStore(project_dir)
    store.add_own(own_card_of(), None)
    store.add_own(own_card_of(), None)
    labels = project_dir / "annotations.json"
    labels.write_text('{"images": {"i1": [{"label": "a", "score": 0.9, "model": "m1"}]}}', encoding="utf-8")
    before = sorted(p.relative_to(project_dir) for p in project_dir.rglob("*"))
    store.set_current(2)
    store.set_current(None)
    assert sorted(p.relative_to(project_dir) for p in project_dir.rglob("*")) == before
    assert labels.read_text(encoding="utf-8").count('"model": "m1"') == 1


def test_set_check_merges_into_the_check(tmp_path):
    store = ModelStore(tmp_path / "project")
    number = store.add_own(own_card_of(), None)["number"]
    assert store.set_check(number, status="queued", job="j1")["check"] == {"status": "queued", "job": "j1"}
    assert store.set_check(number, status="done", images=3)["check"] == {
        "status": "done",
        "job": "j1",
        "images": 3,
    }
    assert store.get(number)["check"]["images"] == 3
    with pytest.raises(ModelNotFound):
        store.set_check(99, status="done")


def test_the_lock_of_a_project_is_shared_by_its_stores(tmp_path):
    first, second = ModelStore(tmp_path / "project"), ModelStore(tmp_path / "project")
    assert first.lock is second.lock


def test_an_own_model_has_no_export_formats(tmp_path):
    card = ModelStore(tmp_path / "project").add_own(own_card_of(model="resnet18"), None)
    assert card["export_formats"] == [] and export_formats(card) == []


def test_an_open_vocabulary_model_is_added_without_a_mapping_but_needs_classes(tmp_path):
    """#625: it looks for the project's classes by name; a mapping sent is ignored."""
    store = ModelStore(tmp_path)
    with pytest.raises(ModelError) as error:
        store.add_public("grounding_dino_tiny", {}, [])
    assert error.value.code == "open_vocabulary_no_classes"
    card = store.add_public("grounding_dino_tiny", {"x": "cat"}, ["cat", "dog"], "by name")
    assert card["open_vocabulary"] and card["mapping"] == {} and card["classes"] == []
    assert card["model"] == "grounding_dino:IDEA-Research/grounding-dino-tiny" and card["note"] == "by name"
    assert not store.add_public("coco_fasterrcnn_mobilenet_v3", {"person": "cat"}, ["cat"])["open_vocabulary"]


def test_a_grid_is_saved_with_the_configuration_of_its_best_child(models):
    _, state, runner = models
    runs = RunStore(state.store.dir(1))
    config = RunConfig(
        dataset=1,
        model="resnet18",
        params={"epochs": 2},
        metric="accuracy",
        mode="grid",
        grid={"score": [0.3, 0.9], "start": ["scratch", "finetune"]},
    )
    n = runs.create(config)["number"]
    runner.enqueue(1, n)
    run = wait_for(lambda: (r := runs.get(n))["status"] == "done" and r)
    best = run["best_child"]
    child = runs.child_config(n, best)
    assert child.params["score"] == 0.9 and child.start != config.start == "transfer"
    card = ModelStore(state.store.dir(1)).save_run(n)
    folder = ModelStore(state.store.dir(1)).path(card["number"])
    assert (folder / "config.yaml").read_text() == (runs.child_path(n, best) / "config.yaml").read_text()
    assert (folder / "grid.yaml").read_text() == (runs.path(n) / "config.yaml").read_text()
    assert card["child"] == best and card["start"] == child.start and card["model"] == child.model
    assert card["mode"] == "grid" and card["fold"] == config.fold


def test_a_model_is_shown_by_the_value_its_run_was_selected_by(models):
    """#2598: a regression of two targets is shown by its normalized error, not the mean in mixed units."""
    client, state, runner = models
    n = finished_run(state, runner)
    runs = RunStore(state.store.dir(1))
    results = json.loads((runs.path(n) / "results.json").read_text(encoding="utf-8"))
    (runs.path(n) / "results.json").write_text(
        json.dumps({**results, "selection": "rmse_norm"}), encoding="utf-8"
    )
    card = client.post("/api/projects/1/models", json={"run": n}).json()
    assert card["metric"] == "rmse_norm"


def test_run_records_classes_and_survives_deleted_version(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and run["classes"] == ["a", "b"]
    DatasetStore(state.store.dir(1)).delete(1)
    resp = client.post("/api/projects/1/models", json={"run": n})
    assert resp.status_code == 200 and resp.json()["classes"] == ["a", "b"]


def test_old_run_without_classes_and_deleted_version_is_a_readable_error(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    wait_for(settled(store, n))  # the runner writes run.json once more after "done"
    run = json.loads((store.path(n) / "run.json").read_text())
    del run["classes"]
    (store.path(n) / "run.json").write_text(json.dumps(run))
    DatasetStore(state.store.dir(1)).delete(1)
    resp = client.post("/api/projects/1/models", json={"run": n})
    assert resp.status_code == 400 and "deleted" in resp.json()["detail"]


def test_old_run_without_classes_reads_the_version(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    wait_for(settled(store, n))  # the runner writes run.json once more after "done"
    run = json.loads((store.path(n) / "run.json").read_text())
    del run["classes"]
    (store.path(n) / "run.json").write_text(json.dumps(run))
    resp = client.post("/api/projects/1/models", json={"run": n})
    assert resp.status_code == 200 and resp.json()["classes"] == ["a", "b"]


def test_composite_keeps_mean_and_best_fold_value(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, dataset=2, fold="all", mode="grid", params={"epochs": 2}, grid={"score": [0.8, 0.4]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert run["best"]["value"] == pytest.approx(0.805)
    assert run["best"]["best_fold_value"] == pytest.approx(0.81)  # fold 2 of the best combination
    results = store.results(n)
    assert results["best_value"] == pytest.approx(0.805) and results["best_fold_value"] == pytest.approx(0.81)
    card = client.post("/api/projects/1/models", json={"run": n}).json()
    assert card["value"] == pytest.approx(0.805) and card["best_fold_value"] == pytest.approx(0.81)


def test_export_missing_files_and_stale_files(setup, tmp_path):
    client, state, runner = setup
    save_model(client, state, runner)
    store = ModelStore(state.store.dir(1))
    folder = store.path(1)
    (tmp_path / "export_onnx.py").write_text(FAKE_EXPORT_PARTIAL)
    (folder / "model.onnx").write_bytes(b"old")
    runner.enqueue_export(1, 1, "onnx")
    failed = wait_for(lambda: (e := store.get(1)["exports"]["onnx"])["status"] == "failed" and e)
    assert failed["error"] == "disk full"
    assert not (folder / "model.onnx").exists() and not (folder / "model.part").exists()
    assert wait_for(lambda: tmp_dirs(runner) == [])

    (folder / "config.yaml").unlink()
    runner.enqueue_export(1, 1, "onnx")
    failed = wait_for(
        lambda: (e := store.get(1)["exports"]["onnx"])["status"] == "failed" and "missing" in e["error"] and e
    )
    assert "best.pt" in failed["error"] and "FileNotFound" not in failed["error"]


def _get_vanishing(self, calls, original, number):
    """``ModelStore.get`` where the model is "deleted" after the first read."""
    calls["n"] += 1
    if calls["n"] == 2:  # the first read is inside set_export(running); the model is then "deleted"
        raise ModelNotFound(number)
    return original(self, number)


def _set_export_noting_part(self, folder, seen, original, number, fmt, **fields):
    """``ModelStore.set_export`` that notes whether the partial file is still there when a failure is set."""
    if fields.get("status") == "failed":
        seen.append((folder / "model.part").exists())
    return original(self, number, fmt, **fields)


def test_export_of_a_model_deleted_midway_is_readable(setup, monkeypatch):
    client, state, runner = setup
    save_model(client, state, runner)
    store = ModelStore(state.store.dir(1))
    calls = {"n": 0}
    monkeypatch.setattr(ModelStore, "get", partialmethod(_get_vanishing, calls, ModelStore.get))
    runner._export(1, 1, "onnx", _NoProgress())
    monkeypatch.undo()
    failed = store.get(1)["exports"]["onnx"]
    assert failed["status"] == "failed" and failed["error"] == "This model was deleted."


class _NoProgress:
    def check(self):
        pass

    def update(self, **kwargs):
        pass


def test_save_note_is_capped(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    wait_for(finished(store, n))
    card = client.post("/api/projects/1/models", json={"run": n, "note": "  " + "x" * 900}).json()
    assert card["note"] == "x" * 500


def test_partial_export_is_gone_before_the_failure_is_recorded(setup, tmp_path, monkeypatch):
    client, state, runner = setup
    save_model(client, state, runner)
    store = ModelStore(state.store.dir(1))
    folder = store.path(1)
    (tmp_path / "export_onnx.py").write_text(FAKE_EXPORT_PARTIAL)
    seen: list = []
    watching = partialmethod(_set_export_noting_part, folder, seen, ModelStore.set_export)
    monkeypatch.setattr(ModelStore, "set_export", watching)
    runner.enqueue_export(1, 1, "onnx")
    wait_for(lambda: store.get(1)["exports"]["onnx"]["status"] == "failed")
    assert seen == [False]


LEGACY_CARD = {"task_kind": "regression", "metric": "rmse", "value": 10.8, "classes": ["a", "b"]}


def test_a_regression_saved_by_its_mixed_unit_error_is_shown_by_the_normalised_one():
    """#3180: validation and test of one model are in one measure: the normalised error the results hold."""
    results = {"val": {"rmse": 10.8, "rmse_norm": 1.1}, "test": {"rmse": 8.0, "rmse_norm": 0.8}}
    assert normalised_regression(LEGACY_CARD, results) == {"metric": "rmse_norm", "value": 1.1}
    assert normalised_regression({**LEGACY_CARD, "metric": "mae"}, {"val": {"mae_norm": 0.5}}) == {
        "metric": "mae_norm",
        "value": 0.5,
    }


def test_the_normalised_error_is_worked_out_from_the_targets_when_the_results_lack_it():
    per = {
        "a": {"count": 3, "nrmse": 1.0, "nmae": 0.5},
        "b": {"count": 3, "nrmse": 2.0, "nmae": 1.5},
        "c": {"count": 0},
    }
    results = {"val": {"rmse": 9.0, "per_target": per}, "test": {"rmse": 7.0, "per_target": per}}
    assert normalised_regression(LEGACY_CARD, results) == {"metric": "rmse_norm", "value": 1.5}
    filled = with_normalised_parts(results)
    assert filled["val"]["rmse_norm"] == 1.5 and filled["test"]["mae_norm"] == 1.0
    assert "rmse_norm" not in results["val"], "the results read are not changed"


def test_a_regression_the_results_cannot_normalise_says_its_units_are_mixed():
    assert normalised_regression(LEGACY_CARD, {"val": {"rmse": 10.8}}) == {"mixed_units": True}
    assert normalised_regression(LEGACY_CARD, {}) == {"mixed_units": True}


def test_only_a_regression_of_two_targets_or_more_by_rmse_or_mae_is_changed():
    results = {"val": {"rmse_norm": 1.1}}
    assert normalised_regression({**LEGACY_CARD, "classes": ["a"]}, results) == {}, (
        "one target keeps its unit"
    )
    assert normalised_regression({**LEGACY_CARD, "metric": "r2"}, results) == {}
    assert normalised_regression({**LEGACY_CARD, "metric": "rmse_norm"}, results) == {}
    assert normalised_regression({**LEGACY_CARD, "task_kind": "classification"}, results) == {}
    assert with_normalised_parts({"val": {"accuracy": 0.9}}) == {"val": {"accuracy": 0.9}}


def test_a_save_cut_before_the_card_leaves_the_run_its_weights_to_save_again(models, monkeypatch):
    """#4525: the weights leave the run only after the model's card is written."""
    _, state, runner = models
    run = finished_run(state, runner)
    runs, store = RunStore(state.store.dir(1)), ModelStore(state.store.dir(1))
    write_json = store_module.write_json
    monkeypatch.setattr(store_module, "write_json", partial(_cut, write_json))
    with pytest.raises(SystemExit):
        store.save_run(run)
    assert (runs.path(run) / "best.pt").exists() and store.list() == []
    monkeypatch.setattr(store_module, "write_json", write_json)
    card = store.save_run(run)
    assert (store.path(card["number"]) / "best.pt").exists() and not (runs.path(run) / "best.pt").exists()


def _cut(write_json, path, data, *args):
    """A stop of the app just as the model's card is written (the other files are written)."""
    if path.name == "model.json":
        raise SystemExit(3)
    write_json(path, data, *args)
