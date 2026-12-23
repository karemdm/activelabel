import hashlib
import json
import textwrap

import pytest
from training_fakes import FAKE_WORKER, FakeEnv, tmp_dirs, wait_for

from activelabel.training.models.own_models import new_card
from activelabel.training.models.store import (
    ModelError,
    ModelNotFound,
    ModelStore,
    export_formats,
    predicts_here,
    suggested_thresholds,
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


def test_only_a_model_that_predicts_here_becomes_or_is_made_the_current_one(models):
    """#2331: a saved YOLO run does not become the current model, and it cannot be made current."""
    client, state, runner = models
    yolo = client.post("/api/projects/1/models", json={"run": finished_run(state, runner, "yolo26n-cls")})
    assert yolo.json()["current"] is False and yolo.json()["can_predict"] is False
    resnet = client.post("/api/projects/1/models", json={"run": finished_run(state, runner)}).json()
    assert resnet["current"] is True and ModelStore(state.store.dir(1)).current() == resnet["number"]
    refused = client.patch(f"/api/projects/1/models/{yolo.json()['number']}", json={"current": True})
    assert refused.status_code == 409 and refused.json()["code"] == "model_cannot_predict"
    assert client.get("/api/projects/1/models").json()["current"] == resnet["number"]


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


def test_detection_models_export_and_regression_ones_are_refused(models):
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
    assert client.get("/api/projects/1/models/1").json()["export_formats"] == []
    before = len(runner.environment.ensured)
    resp = client.post("/api/projects/1/models/1/export", json={"format": "onnx"})
    assert resp.status_code == 400 and resp.json()["code"] == "export_not_available"
    assert resp.json()["params"] == {"format": "onnx"}
    assert len(runner.environment.ensured) == before  # nothing queued, nothing installed


def test_an_export_whose_model_became_unexportable_fails_in_its_job(models):
    client, state, runner = models
    run = finished_run(state, runner)
    client.post("/api/projects/1/models", json={"run": run})
    store = ModelStore(state.store.dir(1))
    store.set_export(1, "onnx", status="queued")
    store.update(1, model="reg_resnet18")  # changed while the export waited
    before = len(runner.environment.ensured)
    runner._export(1, 1, "onnx", NoProgress())
    failed = export_state(client, 1)
    assert failed["status"] == "failed" and "comes later" in failed["error"] and "PyTorch" in failed["error"]
    assert len(runner.environment.ensured) == before  # nothing installed


class NoProgress:
    """A job progress handle that is never cancelled."""

    def check(self) -> None:
        """Never raises."""


def test_fake_worker_is_shared():
    assert "best.pt" in FAKE_WORKER


def test_the_run_list_says_whether_each_run_still_has_its_weights(models):
    client, state, runner = models
    run = finished_run(state, runner)

    def listed():
        return {r["number"]: r for r in client.get("/api/projects/1/runs").json()["runs"]}[run]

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


def test_a_model_of_the_ultralytics_family_is_marked_as_unable_to_predict(tmp_path):
    """#1105: the cards say whether the model can pre-annotate and be evaluated; a YOLO one never leads."""
    store = ModelStore(tmp_path / "project")
    own = store.add_own(own_card_of(), None)
    assert own["can_predict"] is True
    yolo = store.path(2)
    yolo.mkdir(parents=True)
    (yolo / "model.json").write_text(json.dumps({"number": 2, "model": "yolo26n"}), encoding="utf-8")
    resnet = store.path(3)
    resnet.mkdir(parents=True)
    (resnet / "model.json").write_text(json.dumps({"number": 3, "model": "resnet18"}), encoding="utf-8")
    assert [c["can_predict"] for c in store.list()] == [True, False, True]
    assert predicts_here({"model": "yolo26n"}) is False and predicts_here(
        {"model": "yolo26n", "source": "own"}
    )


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
