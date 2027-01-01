import json

import pytest
from api_client import make_client, upload
from sample_images import make_image
from training_api_cases import BODY, RUNS, fake_gpus, pose_project, training_project

from activelabel.datasets.store import DatasetStore
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment import setup as environment
from activelabel.training.environment.packages import PINNED_VERSIONS
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.web.core.api_common import OFFSET_MAX
from activelabel.web.core.features_report import forget_environment

CHECK_PATH = environment.TrainingEnvironment.check_path  # the real check, which conftest.py switches off

PINS = PINNED_VERSIONS  # torch and torchvision count as installed only at these versions


def test_create_list_get_delete(tmp_path):
    client, _ = training_project(tmp_path)
    created = client.post(
        RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn", "params": {"epochs": 2}}
    )
    assert created.status_code == 200, created.text
    run = created.json()
    assert run["number"] == 1 and run["status"] == "queued" and run["model"] == "fasterrcnn_resnet50_fpn"
    assert run["augmentations"] is None
    assert [r["number"] for r in client.get(RUNS).json()["runs"]] == [1]

    one = client.get(f"{RUNS}/1").json()
    assert one["config"]["params"] == {"epochs": 2} and one["config"]["metric"] == "map50_95"
    assert one["config"]["dataset_fingerprint"] and one["metrics"] == [] and one["results"] is None

    assert client.request("DELETE", f"{RUNS}/1").status_code == 400
    assert client.request("DELETE", f"{RUNS}/1", json={"confirm": True}).json() == {"deleted": True}
    assert client.get(f"{RUNS}/1").status_code == 404


def test_the_place_in_the_queue_comes_from_the_runner_not_from_the_run_file(tmp_path):
    """Canceling many queued runs wrote every waiting run again: the place is now kept in memory."""
    client, state = training_project(tmp_path)
    assert client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).status_code == 200
    RunStore(state.store.dir(1)).update(1, queue_position=9)  # written by an older version
    state.runner.queue_positions = lambda project_id: {1: 3}
    assert client.get(RUNS).json()["runs"][0]["queue_position"] == 3
    assert client.get(f"{RUNS}/1").json()["queue_position"] == 3
    state.runner.queue_positions = lambda project_id: {}
    assert client.get(f"{RUNS}/1").json()["queue_position"] is None


def test_readable_errors(tmp_path):
    client, _ = training_project(tmp_path)
    cases = [
        ({"dataset": 1, "model": "resnet18"}, 400, "not for detection"),
        ({"dataset": 1, "model": "yolov8n", "params": {"epochs": 0}}, 400, "at least"),
        ({"dataset": 1, "model": "yolov8n", "gpu": "cuda"}, 400, "Unknown option"),
        ({"dataset": 1, "model": "yolov8n", "fold": 0}, 400, "no folds"),
        ({"dataset": 5, "model": "yolov8n"}, 404, "does not exist"),
        ({"model": "yolov8n"}, 400, "dataset"),
    ]
    for body, status, text in cases:
        response = client.post(RUNS, json=body)
        assert response.status_code == status and text in response.json()["detail"], body
    assert client.get(RUNS).json()["runs"] == []
    assert client.get("/api/projects/9/runs").status_code == 404


def test_fold_only_for_kfold_versions(tmp_path):
    client, _ = training_project(tmp_path, kfold=3)
    assert client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).status_code == 200
    assert client.get(f"{RUNS}/1").json()["config"]["fold"] == "all"
    assert (
        client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn", "fold": 1}).status_code
        == 200
    )
    assert (
        client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn", "fold": 3}).status_code
        == 400
    )


def test_log_tail_metric_and_environment(tmp_path, monkeypatch):
    client, state = training_project(tmp_path)
    run = client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).json()
    assert run["metric"] == "map50_95"  # filled with the default of the model's kind
    folder = RunStore(state.store.dir(1)).path(1)
    (folder / "log.txt").write_text("\n".join(f"line {k}" for k in range(300)), encoding="utf-8")
    assert client.get(f"{RUNS}/1/log", params={"lines": 3}).json()["lines"] == [
        "line 297",
        "line 298",
        "line 299",
    ]
    assert client.get(f"{RUNS}/9/log").status_code == 404
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu", lambda self: None)
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: False)
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu_count", lambda self: 0)
    monkeypatch.setattr(environment.TrainingEnvironment, "mps_hint", staticmethod(lambda: False))
    body = client.get("/api/training/environment").json()
    assert body == {
        "exists": False,
        "build_mismatch": False,
        "packages": {},
        "gpu": None,
        "devices": ["auto", "cpu"],
        "default_size": "n",
    }
    first = client.get("/api/training/environment", params={"model": "resnet18"}).json()
    assert first["install_needed"] is True and {"torch", "torchvision", "pillow"} <= set(first["missing"])
    assert client.get("/api/training/environment", params={"model": "nope"}).status_code == 404
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(
        environment.TrainingEnvironment, "installed", lambda self: {"torch": PINS["torch"], "pillow": "1"}
    )
    forget_environment(environment.TrainingEnvironment(state.settings.workspace).path)  # it changed on disk
    some = client.get("/api/training/environment", params={"model": "resnet18"}).json()
    assert some["missing"] == ["torchvision", "numpy"] and some["install_needed"] is True
    monkeypatch.setattr(
        environment.TrainingEnvironment,
        "installed",
        lambda self: {
            "torch": PINS["torch"],
            "torchvision": PINS["torchvision"],
            "pillow": "1",
            "numpy": "1",
        },
    )
    forget_environment(environment.TrainingEnvironment(state.settings.workspace).path)
    assert (
        client.get("/api/training/environment", params={"model": "resnet18"}).json()["install_needed"]
        is False
    )


def test_a_damaged_run_does_not_hide_the_others(tmp_path):
    client, state = training_project(tmp_path)
    for _ in range(2):
        client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn", "params": {"epochs": 1}})
    (RunStore(state.store.dir(1)).path(1) / "config.yaml").unlink()
    runs = client.get(RUNS).json()["runs"]
    assert [r["number"] for r in runs] == [2, 1]
    assert runs[1]["config_error"] == "config_missing" and runs[0]["model"] == "fasterrcnn_resnet50_fpn"
    assert "config.yaml" not in runs[1]["config_message"] and "\\" not in runs[1]["config_message"]
    assert str(state.store.dir(1)) not in str(runs[1])
    (RunStore(state.store.dir(1)).path(1) / "config.yaml").write_text("{not: [valid", encoding="utf-8")
    damaged = client.get(RUNS).json()["runs"][1]
    assert damaged["config_error"] == "config_damaged" and str(state.store.dir(1)) not in str(damaged)
    one = client.get(f"{RUNS}/1")
    assert one.status_code == 200 and one.json()["config"] is None


def test_a_version_without_training_images_is_refused(tmp_path):
    client, state = training_project(tmp_path)
    path = DatasetStore(state.store.dir(1)).dir / "v1.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["parts"]["train"] = []  # e.g. every training image was excluded by the split options
    path.write_text(json.dumps(data), encoding="utf-8")
    response = client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    assert response.status_code == 400 and "training part" in response.json()["detail"]


def test_deleting_a_version_checks_the_runs_that_use_it(tmp_path):
    client, state = training_project(tmp_path)
    store = RunStore(state.store.dir(1))
    queued = client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).json()["number"]
    path = "/api/projects/1/datasets/1"
    blocked = client.request("DELETE", path, json={"confirm": True, "confirm_runs": True})
    assert blocked.status_code == 409 and f"#{queued}" in blocked.json()["detail"]
    store.update(queued, status="done")  # the run finished
    asked = client.request("DELETE", path, json={"confirm": True})
    assert asked.status_code == 409 and f"#{queued}" in asked.json()["detail"]
    assert client.get(path).status_code == 200
    assert client.request("DELETE", path, json={"confirm": True, "confirm_runs": True}).status_code == 200


def test_a_version_with_classes_the_project_lost_cannot_train(tmp_path):
    client, state = training_project(tmp_path)
    state.store.update(1, classes=["a"])  # the version has "a" and "b"
    refused = client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    assert refused.status_code == 400 and refused.json()["code"] == "dataset_classes_removed"
    assert refused.json()["params"]["classes"] == ["b"]
    state.store.update(1, classes=["a", "b", "c"])  # a class that was only added is fine
    assert client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).status_code == 200


def test_a_run_is_refused_before_it_is_queued_when_the_environment_folder_is_too_long(tmp_path, monkeypatch):
    """#1091: no failed run is left in the history for a folder Windows will not take."""
    monkeypatch.setattr(environment, "IS_WINDOWS", True)
    monkeypatch.setattr(environment, "MAX_PATH_LENGTH", 0)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: False)
    monkeypatch.setattr(environment.TrainingEnvironment, "check_path", CHECK_PATH)
    client, _ = training_project(tmp_path)
    refused = client.post(RUNS, json=BODY)
    assert refused.status_code == 400 and refused.json()["code"] == "path_too_long"
    assert client.get(RUNS).json()["runs"] == []


def _boom(self):
    raise AssertionError("the computer must not be looked at")


def test_a_run_stores_the_device_it_asked_for(tmp_path, monkeypatch):
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu_count", _boom)
    client, state = training_project(tmp_path)
    assert client.post(RUNS, json={**BODY, "device": "cpu"}).status_code == 200
    assert client.post(RUNS, json=BODY).status_code == 200
    assert client.post(RUNS, json={**BODY, "device": None}).status_code == 200
    store = RunStore(state.store.dir(1))
    assert [store.get(n)["device_choice"] for n in (1, 2, 3)] == ["cpu", "auto", "auto"]
    assert "device" not in client.get(f"{RUNS}/1").json()["config"]  # not part of the configuration


def test_a_gpu_that_exists_is_accepted(tmp_path, monkeypatch):
    fake_gpus(monkeypatch, count=2)
    client, state = training_project(tmp_path)
    assert client.post(RUNS, json={**BODY, "device": "cuda:1"}).status_code == 200
    assert RunStore(state.store.dir(1)).get(1)["device_choice"] == "cuda:1"


def test_a_device_this_computer_lacks_is_refused_and_nothing_is_queued(tmp_path, monkeypatch):
    fake_gpus(monkeypatch, count=1)
    client, state = training_project(tmp_path)
    for device in ("cuda:7", "mps"):
        refused = client.post(RUNS, json={**BODY, "device": device})
        assert refused.status_code == 400 and refused.json()["code"] == "device_unavailable", refused.text
    assert client.get(RUNS).json()["runs"] == []
    assert RunStore(state.store.dir(1)).list() == []


@pytest.mark.parametrize("device", ["bogus", "gpu1", 5])
def test_a_device_that_is_not_a_device_is_refused(tmp_path, monkeypatch, device):
    fake_gpus(monkeypatch)
    client, _ = training_project(tmp_path)
    refused = client.post(RUNS, json={**BODY, "device": device})
    assert refused.status_code == 400 and refused.json()["code"] == "device_invalid", refused.text
    assert client.get(RUNS).json()["runs"] == []


def test_warnings_and_errors_come_with_their_codes(tmp_path):
    client, state = training_project(tmp_path)
    store = RunStore(state.store.dir(1))
    n = store.create(RunConfig(dataset=1, model="fasterrcnn_resnet50_fpn"))["number"]
    coded = {"code": "batch_halved", "params": {"from": 8, "to": 4}, "message": "halved"}
    store.update(
        n,
        status="failed",
        warnings=["an old plain warning", coded],
        error="no memory",
        error_code="out_of_memory",
        error_params={},
    )
    run = client.get(f"{RUNS}/{n}").json()
    assert run["warnings"] == [{"code": "", "params": {}, "message": "an old plain warning"}, coded]
    assert run["error_code"] == "out_of_memory" and run["error_params"] == {}
    listed = client.get(RUNS).json()["runs"][0]
    assert listed["warnings"][1]["code"] == "batch_halved" and listed["error_code"] == "out_of_memory"


def test_yolo_run_is_refused_until_the_licence_is_accepted(tmp_path):
    client, _ = training_project(tmp_path)
    body = {"dataset": 1, "model": "yolov8n", "params": {"epochs": 1}}
    refused = client.post(RUNS, json=body)
    assert refused.status_code == 400 and refused.json()["code"] == "licence_not_accepted"
    assert refused.json()["params"] == {"licence": "ultralytics", "name": "AGPL-3.0"}
    assert client.get(RUNS).json()["runs"] == []
    assert client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).status_code == 200
    client.post("/api/training/licences/ultralytics/accept", json={"accept": True})
    created = client.post(RUNS, json=body)
    assert created.status_code == 200 and created.json()["model"] == "yolov8n"


def test_a_finished_run_without_stored_alerts_gets_them_from_its_results(tmp_path):
    client, state = training_project(tmp_path)
    assert client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).status_code == 200
    store = RunStore(state.store.dir(1))
    assert client.get(RUNS).json()["runs"][0]["alerts"] == []  # queued: none
    store.update(1, status="done")
    (store.path(1) / "results.json").write_text(
        json.dumps({"metric": "map50", "val": {"map50": 0.0}}), encoding="utf-8"
    )
    expected = [{"code": "metric_zero", "params": {"metric": "map50"}}]
    assert client.get(RUNS).json()["runs"][0]["alerts"] == expected
    assert client.get(f"{RUNS}/1").json()["alerts"] == expected
    store.update(1, alerts=[])  # stored alerts win (the runner wrote them)
    assert client.get(f"{RUNS}/1").json()["alerts"] == []


def test_a_flip_without_pairs_is_refused_when_the_project_has_none_and_accepted_when_it_has(tmp_path):
    custom = {"dataset": 1, "model": "keypointrcnn_resnet50_fpn", "augmentations": [{"name": "hflip"}]}
    client = pose_project(tmp_path / "none", {})
    refused = client.post(RUNS, json=custom)
    assert refused.status_code == 400 and refused.json()["code"] == "augmentation_flip_pairs_required"
    own = {**custom, "augmentations": [{"name": "hflip", "params": {"flip_pairs": []}}]}
    assert client.post(RUNS, json=own).status_code == 200

    client = pose_project(
        tmp_path / "pairs", {"keypoint_names": ["a", "l", "r"], "keypoint_flip_pairs": [[1, 2]]}
    )
    assert client.post(RUNS, json=custom).status_code == 200


# -- the model as a grid dimension and the plan of a run (#730) --------------------------------------------

PLAN = "/api/projects/1/training/plan"
YOLO_GRID = {
    "dataset": 1,
    "mode": "grid",
    "models": ["yolo26s", "yolo26n", "fasterrcnn_mobilenet_v3_large_fpn"],
}


def test_a_grid_of_models_needs_every_licence_and_is_created_with_them(tmp_path):
    client, _ = training_project(tmp_path)
    body = {**YOLO_GRID, "params": {"epochs": 1}, "grid": {"lr": [0.01, 0.001]}, "device": "cpu"}
    refused = client.post(RUNS, json=body)
    assert refused.status_code == 400 and refused.json()["code"] == "licence_not_accepted"
    client.post("/api/training/licences/ultralytics/accept", json={"accept": True})
    run = client.post(RUNS, json=body).json()
    assert run["models"] == ["yolo26n", "yolo26s", "fasterrcnn_mobilenet_v3_large_fpn"]
    assert run["model"] == "yolo26n" and run["mode"] == "grid"


def test_the_plan_counts_and_breaks_down_the_trainings_without_creating_anything(tmp_path):
    client, _ = training_project(tmp_path, kfold=2)
    body = {
        **YOLO_GRID,
        "grid": {"lr": [0.01, 0.001], "batch_size": [8]},
        "params": {"epochs": 3},
        "fold": "all",
    }
    plan = client.post(PLAN, json=body).json()
    assert plan["count"] == 12 and plan["combinations"] == 6 and plan["folds"] == 2
    assert [(f["name"], f["count"]) for f in plan["factors"]] == [("model", 3), ("lr", 2), ("fold", 2)]
    assert plan["factors"][0]["values"] == ["yolo26n", "yolo26s", "fasterrcnn_mobilenet_v3_large_fpn"]
    assert (plan["max"], plan["warn_at"], plan["level"]) == (50, 40, "ok")
    assert plan["licences"] == [{"id": "ultralytics", "name": "AGPL-3.0", "accepted": False}]
    assert plan["error"]["code"] == "licence_not_accepted" and not plan["valid"]
    assert plan["epochs"] == 36 and plan["download_mb"] > 0 and plan["estimate"] is None
    assert "licence" in [w["code"] for w in plan["review"]["warnings"]]
    client.post("/api/training/licences/ultralytics/accept", json={"accept": True})
    plan = client.post(PLAN, json=body).json()
    assert plan["valid"] and plan["error"] is None and plan["licences"][0]["accepted"]
    assert "licence" not in [w["code"] for w in plan["review"]["warnings"]]  # accepted: nothing left to warn
    assert client.get(RUNS).json()["runs"] == []


def test_the_plan_counts_a_selection_over_the_limit_and_says_why(tmp_path):
    client, _ = training_project(tmp_path)
    body = {**YOLO_GRID, "grid": {"lr": [0.1, 0.01, 0.001], "batch_size": [4, 8, 16, 32, 64, 2]}}
    plan = client.post(PLAN, json=body).json()
    assert plan["count"] == 54 and plan["level"] == "over" and plan["folds"] == 1
    assert plan["error"]["code"] == "grid_too_big" and plan["error"]["params"]["total"] == 54
    assert plan["epochs"] is None and plan["download_mb"] is None


def test_the_plan_refuses_a_grid_over_the_seed(tmp_path):
    client, _ = training_project(tmp_path)
    plan = client.post(PLAN, json={**YOLO_GRID, "grid": {"lr": [0.1, 0.01], "seed": [1, 2]}}).json()
    assert plan["error"]["code"] == "grid_seed_not_allowed" and not plan["valid"]


def test_the_plan_of_a_single_run_and_of_a_wrong_selection(tmp_path):
    client, _ = training_project(tmp_path)
    plan = client.post(
        PLAN, json={"dataset": 1, "model": "fasterrcnn_mobilenet_v3_large_fpn", "device": "x"}
    ).json()
    assert plan["count"] == 1 and plan["factors"] == [] and plan["valid"] and plan["licences"] == []
    assert plan["epochs"] == 10 and plan["double_compensation"] == 0
    missing = client.post(PLAN, json={"dataset": 9, "model": "fasterrcnn_mobilenet_v3_large_fpn"}).json()
    assert missing["error"]["code"] == "dataset_not_found" and missing["count"] == 1
    wrong = client.post(PLAN, json={"dataset": 1, "models": ["yolo26n", "resnet18"], "mode": "grid"}).json()
    assert wrong["count"] == 2 and wrong["error"]["code"] == "model_wrong_type"
    assert wrong["error"]["params"]["model"] == "resnet18"
    odd = client.post(PLAN, json={"dataset": "x", "models": "yolo26n", "grid": []}).json()
    assert odd["count"] == 1 and odd["error"]["code"] == "models_not_list"
    assert client.post("/api/projects/9/training/plan", json={}).status_code == 404


def test_the_plan_ends_with_the_review_of_each_training_and_the_config_yaml(tmp_path):
    """#957: the last step of the dialog; created, the run stores the same config.yaml."""
    client, state = training_project(tmp_path)
    body = {
        "dataset": 1,
        "mode": "grid",
        "model": "fasterrcnn_mobilenet_v3_large_fpn",
        "grid": {"lr": [0.01, 0.001]},
    }
    plan = client.post(PLAN, json=body).json()
    shown = plan["review"]
    assert [c["id"] for c in shown["children"]] == ["c1", "c2"]
    assert [c["params"]["lr"] for c in shown["children"]] == [0.01, 0.001]
    assert {w["code"] for w in shown["warnings"]} <= {"few_val_images"}
    run = client.post(RUNS, json=body).json()
    stored = (RunStore(state.store.dir(1)).path(run["number"]) / "config.yaml").read_text(encoding="utf-8")
    assert stored == shown["config_yaml"]
    wrong = client.post(PLAN, json={**body, "grid": {"lr": [0.01, "x"]}}).json()
    assert wrong["review"] is None


def test_export_runs_csv_in_both_languages(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    client.patch(f"{RUNS}/1", json={"name": "A;B", "tags": ["t1", "t2"]})
    store = RunStore(state.store.dir(1))
    store.update(1, status="done", started="2026-01-01T10:00:00+00:00", finished="2026-01-01T10:00:30+00:00")
    (store.path(1) / "results.json").write_text(
        json.dumps({"metric": "map50_95", "val": {"map50_95": 0.5}}), encoding="utf-8"
    )
    pt = client.get("/api/projects/1/runs.csv", params={"lang": "pt"})
    assert pt.status_code == 200 and pt.headers["content-type"].startswith("text/csv")
    assert "runs-1.csv" in pt.headers["content-disposition"]
    assert pt.content.startswith(b"\xef\xbb\xbf")
    lines = pt.content.decode("utf-8-sig").split("\r\n")
    assert lines[0].startswith("Execução;Nome;Tags") and len(lines) == 3 and lines[2] == ""
    assert '"A;B"' in lines[1] and ";0,5;" in lines[1] and ";30,0;" in lines[1]
    en = client.get("/api/projects/1/runs.csv", params={"lang": "en"}).content.decode("utf-8-sig")
    assert en.startswith("Run,Name,Tags") and ",0.5," in en and ",30.0," in en
    by_header = client.get("/api/projects/1/runs.csv", headers={"accept-language": "pt-BR"})
    assert by_header.content.decode("utf-8-sig").startswith("Execução;")
    assert client.get("/api/projects/9/runs.csv").status_code == 404


def _csv_numbers(client, **params):
    """The run numbers of the runs CSV, in its order."""
    text = client.get("/api/projects/1/runs.csv", params={"lang": "en", **params}).content.decode("utf-8-sig")
    return [line.split(",")[0] for line in text.split("\r\n")[1:] if line]


def test_export_runs_csv_keeps_the_runs_and_the_order_of_the_table(tmp_path):
    client, state = training_project(tmp_path)
    for _ in range(3):
        client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    client.patch(f"{RUNS}/2", json={"tags": ["keep"]})
    client.patch(f"{RUNS}/3", json={"tags": ["keep"]})
    RunStore(state.store.dir(1)).update(3, status="failed")
    assert _csv_numbers(client) == ["3", "2", "1"]
    assert _csv_numbers(client, tag="keep", desc="false") == ["2", "3"]
    assert _csv_numbers(client, tag="keep", status="failed") == ["3"]
    assert _csv_numbers(client, q="#1") == ["1"]


def test_export_metrics_csv(tmp_path):
    client, state = training_project(tmp_path)
    client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    empty = client.get(f"{RUNS}/1/metrics.csv", params={"lang": "en"})
    assert empty.status_code == 200 and empty.content == b"\xef\xbb\xbf"
    store = RunStore(state.store.dir(1))
    (store.path(1) / "metrics.jsonl").write_text(
        '{"epoch": 1, "loss": 0.5}\n{"epoch": 2, "loss": 0.25}\n', encoding="utf-8"
    )
    pt = client.get(f"{RUNS}/1/metrics.csv", params={"lang": "pt"})
    assert "run-1-metrics.csv" in pt.headers["content-disposition"]
    assert pt.content.decode("utf-8-sig") == "epoch;loss\r\n1;0,5\r\n2;0,25\r\n"
    assert client.get(f"{RUNS}/1/metrics.csv", params={"child": "c1"}).json()["code"] == "run_not_found"
    assert client.get(f"{RUNS}/9/metrics.csv").status_code == 404


def _segmentation_setup(tmp_path, mode):
    client, state = make_client(tmp_path)
    body = {"name": "P", "task": "segmentation", "classes": ["a", "b"], "segmentation_mode": mode}
    assert client.post("/api/projects", json=body).status_code == 200
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(20)]
    assert upload(client, 1, paths).status_code == 200
    polygon = [[0.1, 0.1], [0.6, 0.1], [0.6, 0.6]]
    images = {
        r.id: [Label("a" if k % 3 else "b", polygons=[polygon])]
        for k, r in enumerate(state.manifest(1).all())
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.SEGMENTATION, ["a", "b"], images, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    return client


def test_a_semantic_project_refuses_to_train_instance_models(tmp_path):
    client = _segmentation_setup(tmp_path, "semantic")
    refused = client.post(RUNS, json={"dataset": 1, "model": "maskrcnn_resnet50_fpn"})
    assert refused.status_code == 400 and refused.json()["code"] == "model_instance_in_semantic"
    assert refused.json()["params"] == {"models": ["maskrcnn_resnet50_fpn"]}
    plan = client.post("/api/projects/1/training/plan", json={"dataset": 1, "model": "maskrcnn_resnet50_fpn"})
    assert plan.json()["valid"] is False and plan.json()["error"]["code"] == "model_instance_in_semantic"
    assert client.get(RUNS).json()["runs"] == []
    ok = client.post(RUNS, json={"dataset": 1, "model": "deeplabv3_resnet50"})
    assert ok.status_code == 200, ok.text


def test_an_instance_project_trains_instance_and_semantic_models(tmp_path):
    client = _segmentation_setup(tmp_path, "instance")
    assert client.post(RUNS, json={"dataset": 1, "model": "maskrcnn_resnet50_fpn"}).status_code == 200
    assert client.post(RUNS, json={"dataset": 1, "model": "deeplabv3_resnet50"}).status_code == 200


def test_the_plan_of_a_random_search_lists_what_it_draws_and_the_run_trains_it(tmp_path):
    """#968: the plan shows the drawn combinations before queueing; the same seed draws the same ones."""
    client, _ = training_project(tmp_path)
    space = {"lr": {"min": 1e-4, "max": 1e-1, "scale": "log"}, "batch_size": [8, 16]}
    body = {
        "dataset": 1,
        "model": "fasterrcnn_mobilenet_v3_large_fpn",
        "mode": "random",
        "search": {"trials": 3, "seed": 5, "space": space},
    }
    plan = client.post(PLAN, json=body).json()
    assert plan["valid"] and plan["count"] == 3 and [f["name"] for f in plan["factors"]] == ["trials"]
    assert len(plan["drawn"]) == 3 and plan["drawn"] == client.post(PLAN, json=body).json()["drawn"]
    assert all(1e-4 <= c["lr"] <= 1e-1 and c["batch_size"] in (8, 16) for c in plan["drawn"])
    refused = client.post(PLAN, json={**body, "search": {"trials": 3, "space": {"seed": [1, 2]}}}).json()
    assert refused["error"]["code"] == "grid_seed_not_allowed" and refused["drawn"] is None
    run = client.post(RUNS, json={**body, "params": {"epochs": 1}, "device": "cpu"}).json()
    assert run["mode"] == "random"


def test_the_plan_of_replicas_counts_the_seeds_and_the_run_keeps_them(tmp_path):
    """#965: replicas are the one list of seeds; the plan counts them and the run is created in that mode."""
    client, _ = training_project(tmp_path)
    body = {
        "dataset": 1,
        "model": "fasterrcnn_mobilenet_v3_large_fpn",
        "mode": "replicas",
        "grid": {"seed": [7, 8, 9]},
    }
    plan = client.post(PLAN, json=body).json()
    assert plan["valid"] and plan["count"] == 3 and [f["name"] for f in plan["factors"]] == ["seed"]
    one = client.post(PLAN, json={**body, "grid": {"seed": [7]}}).json()
    assert one["error"]["code"] == "replicas_need_seeds" and not one["valid"]
    run = client.post(RUNS, json={**body, "params": {"epochs": 1}, "device": "cpu"}).json()
    assert run["mode"] == "replicas"


def test_the_list_pages_filters_and_sums_up_every_run(tmp_path):
    """#1775: a page of runs with the summary of all of them; the screen follows its active runs alone."""
    client, state = training_project(tmp_path)
    for _ in range(4):
        assert client.post(RUNS, json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"}).status_code == 200
    store = RunStore(state.store.dir(1))
    store.update(1, status="done", best={"value": 0.5}, packages={"torch": "2"})
    store.update(2, status="done", best={"value": 0.7})
    store.describe(3, name="lr small", tags=["grid"])
    page = client.get(f"{RUNS}?limit=2&offset=1").json()
    assert [r["number"] for r in page["runs"]] == [3, 2] and page["matched"] == 4 and page["total"] == 4
    assert page["counts"] == {"queued": 2, "done": 2} and page["active"] == [4, 3]
    assert page["tags"] == ["grid"] and page["best"]["number"] == 2 and page["lead"] is None  # no weights
    best = client.get(f"{RUNS}?sort=best&desc=true&status=done").json()["runs"]
    assert [r["number"] for r in best] == [2, 1] and "packages" not in best[1]
    assert [r["number"] for r in client.get(f"{RUNS}?q=SMALL&tag=grid").json()["runs"]] == [3]
    live = client.get(f"{RUNS}?numbers=4,9,3").json()
    assert set(live) == {"runs", "total"} and [r["number"] for r in live["runs"]] == [4, 3]
    assert live["total"] == 4  # a screen that sees it change reads the whole list (#1958)
    for bad in ("sort=size", "status=old", "numbers=1;2", "limit=0", "limit=201", "offset=-1"):
        assert client.get(f"{RUNS}?{bad}").status_code == 422, bad


def _code(response, status: int) -> str:
    assert response.status_code == status, response.text
    return response.json()["code"]


def test_training_and_model_errors_have_codes(tmp_path) -> None:
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    runs = "/api/projects/1/runs"
    assert _code(client.get("/api/training/catalog", params={"type": "x"}), 400) == "type_invalid"
    assert _code(client.get("/api/training/environment", params={"model": "x"}), 404) == "model_not_found"
    assert _code(client.post(runs, json={}), 400) == "config_choose"
    assert _code(client.post(runs, json={"dataset": 99}), 404) == "dataset_not_found"
    assert (
        _code(client.post(runs, json={"dataset": 99, "params": {"epochs": -1}}), 404) == "dataset_not_found"
    )
    assert _code(client.post(runs, json={"dataset": 1, "model": "x", "path": "/tmp"}), 400) == (
        "config_unknown_options"
    )
    bad_device = {"dataset": 1, "model": "x", "device": "gpu"}
    assert _code(client.post(runs, json=bad_device), 400) == "device_invalid"
    assert _code(client.post(runs, json={"dataset": 7, "model": "x"}), 404) == "dataset_not_found"
    assert _code(client.get(f"{runs}/9"), 404) == "run_not_found"
    assert _code(client.request("DELETE", f"{runs}/9"), 404) == "run_not_found"  # 404 before 400 (#3864)
    models = "/api/projects/1/models"
    assert _code(client.get(f"{models}/9"), 404) == "model_not_found"
    assert _code(client.post(models, json={"run": 9}), 404) == "run_not_found"
    assert _code(client.post(f"{models}/public", json={"public": "x", "mapping": {}}), 404) == (
        "public_model_not_found"
    )
    assert _code(client.get(f"{models}/9/download/zip"), 404) == "download_unknown"
    body = client.get(f"{models}/9/download/zip").json()
    assert body["params"] == {"kind": "zip"} and body["detail"]


def test_create_run_rejections(setup):
    client, state, runner = setup
    runs = "/api/projects/1/runs"
    assert client.post(runs, json={"dataset": 1, "model": "resnet18"}).status_code == 200
    # a version with no validation images
    no_val = client.post("/api/projects/1/datasets", json={"split": {"train": 100, "val": 0, "test": 0}})
    assert no_val.status_code == 200, no_val.text
    resp = client.post(runs, json={"dataset": no_val.json()["version"], "model": "resnet18"})
    assert resp.status_code == 400 and "no validation" in resp.json()["detail"]
    # a version that lost images
    state.manifest(1).delete([r.id for r in state.manifest(1).all()][:1])
    resp = client.post(runs, json={"dataset": 1, "model": "resnet18"})
    assert resp.status_code == 400 and "deleted" in resp.json()["detail"]


def test_yolo_is_rejected_before_the_environment_until_the_licence_is_accepted(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    upload(client, 1, paths)
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a", bbox=[0, 0, 0.5, 0.5])] for i in ids}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a"], images, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    resp = client.post("/api/projects/1/runs", json={"dataset": 1, "model": "yolov8n"})
    assert resp.status_code == 400 and resp.json()["code"] == "licence_not_accepted"
    assert client.get("/api/projects/1/runs").json()["runs"] == []


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/runs"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422
