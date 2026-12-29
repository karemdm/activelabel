from functools import partialmethod

from api_client import make_client
from training_api_cases import fake_gpus, pose_project

from activelabel.training.environment import setup as environment
from activelabel.training.environment.packages import GpuInfo
from activelabel.web.core import features_report


def test_catalog(tmp_path):
    client, _ = make_client(tmp_path)
    body = client.get("/api/training/catalog", params={"type": "segmentation"}).json()
    assert {m["task_kind"] for m in body["models"]} == {"semantic", "instance"}
    assert all(m["params"] and m["packages"] for m in body["models"])
    assert body["metrics"]["semantic"]["default"] == "miou"
    assert len(client.get("/api/training/catalog").json()["models"]) > len(body["models"])
    assert client.get("/api/training/catalog", params={"type": "x"}).status_code == 400


def test_every_project_type_recommends_a_model_the_catalog_offers(tmp_path):
    """#3554: each type recommends a light model; the semantic mode recommends the semantic one."""
    client, _ = make_client(tmp_path)
    expected = {
        "classification": "mobilenet_v3_small",
        "detection": "ssdlite320_mobilenet_v3_large",
        "keypoints": "yolo26n-pose",
        "regression": "reg_mobilenet_v3_small",
    }
    for kind, first in expected.items():
        body = client.get("/api/training/catalog", params={"type": kind}).json()
        offered = {m["id"] for m in body["models"]}
        assert body["recommended"][0] == first and set(body["recommended"]) <= offered, kind
    instance = client.get("/api/training/catalog", params={"type": "segmentation"}).json()
    semantic = client.get(
        "/api/training/catalog", params={"type": "segmentation", "segmentation_mode": "semantic"}
    ).json()
    assert instance["recommended"][0] == "yolo26n-seg"
    assert semantic["recommended"] == ["lraspp_mobilenet_v3_large"]
    assert client.get("/api/training/catalog").json()["recommended"] == []


def test_the_brief_catalog_gives_the_models_without_their_parameters(tmp_path):
    """#1765: the models screen needs only the names, not the hyperparameters of every architecture."""
    client, _ = make_client(tmp_path)
    full = client.get("/api/training/catalog", params={"type": "segmentation"}).json()
    brief = client.get("/api/training/catalog", params={"type": "segmentation", "brief": True}).json()
    assert list(brief) == ["models"]
    assert [m["id"] for m in brief["models"]] == [m["id"] for m in full["models"]]
    assert not any("params" in m for m in brief["models"])


def test_augmentation_catalog(tmp_path):
    client, _ = make_client(tmp_path)
    body = client.get("/api/training/augmentations").json()
    assert body["levels"] == ["none", "light", "standard", "strong", "custom"]
    assert {"classification", "keypoints"} <= set(body["kinds"])
    assert {"techniques", "presets"} == set(body["kinds"]["detection"])
    only = client.get("/api/training/augmentations", params={"type": "keypoints"}).json()
    assert list(only["kinds"]) == ["keypoints"]
    bad = client.get("/api/training/augmentations", params={"type": "bad"})
    assert bad.status_code == 400 and bad.json()["code"] == "type_invalid"


def test_the_environment_says_when_a_cpu_torch_has_a_gpu_to_use(tmp_path, monkeypatch):
    """#887: the dialog warns that the next training replaces the CPU build of PyTorch."""
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(environment.TrainingEnvironment, "installed", lambda self: {"torch": "2.14.1+cpu"})
    monkeypatch.setattr(
        environment.TrainingEnvironment, "gpu", lambda self: GpuInfo("RTX", "561", "12.6", 12000)
    )
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu_count", lambda self: 1)
    monkeypatch.setattr(environment.sys, "platform", "linux")
    client, state = make_client(tmp_path)
    assert client.get("/api/training/environment").json()["build_mismatch"] is True
    monkeypatch.setattr(environment.TrainingEnvironment, "installed", lambda self: {"torch": "2.14.1+cu126"})
    features_report.forget_environment(environment.TrainingEnvironment(state.settings.workspace).path)
    assert client.get("/api/training/environment").json()["build_mismatch"] is False


def test_reading_the_environment_writes_nothing(tmp_path, monkeypatch):
    """GET /training/environment only reads: no env.json appears, even for a folder outside the workspace."""
    monkeypatch.setattr(environment, "IS_WINDOWS", True)
    monkeypatch.setattr(environment, "MAX_PATH_LENGTH", 0)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu", lambda self: None)
    client, state = make_client(tmp_path)
    assert client.get("/api/training/environment").status_code == 200
    assert not (state.settings.workspace / "training").exists()


def test_the_environment_lists_the_devices(tmp_path, monkeypatch):
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu", lambda self: None)
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: False)
    client, _ = make_client(tmp_path)
    fake_gpus(monkeypatch, count=2, mps=False)
    assert client.get("/api/training/environment").json()["devices"] == ["auto", "cpu", "cuda:0", "cuda:1"]
    features_report.forget_gpus()
    fake_gpus(monkeypatch, count=0, mps=True)
    assert client.get("/api/training/environment").json()["devices"] == ["auto", "cpu", "mps"]
    features_report.forget_gpus()
    fake_gpus(monkeypatch)
    assert client.get("/api/training/environment").json()["devices"] == ["auto", "cpu"]


def test_licences_are_listed_and_accepted_with_a_date(tmp_path):
    client, state = make_client(tmp_path)
    [entry] = client.get("/api/training/licences").json()["licences"]
    assert entry["id"] == "ultralytics" and entry["name"] == "AGPL-3.0" and entry["accepted"] is False
    assert (
        client.post("/api/training/licences/ultralytics/accept", json={}).json()["code"]
        == "licence_not_confirmed"
    )
    assert client.post("/api/training/licences/ultralytics/accept", json={"accept": False}).status_code == 400
    missing = client.post("/api/training/licences/nothing/accept", json={"accept": True})
    assert missing.status_code == 404 and missing.json()["code"] == "licence_not_found"
    accepted = client.post("/api/training/licences/ultralytics/accept", json={"accept": True}).json()
    assert accepted["accepted"] is True and accepted["accepted_at"]
    assert client.get("/api/training/licences").json()["licences"] == [accepted]
    again = client.post("/api/training/licences/ultralytics/accept", json={"accept": True}).json()
    assert again["accepted_at"] == accepted["accepted_at"]  # the first date stays
    assert (state.settings.workspace / "settings.json").exists()
    revoked = client.delete(
        "/api/training/licences/ultralytics"
    ).json()  # #1101: the Settings page can take it back
    assert revoked["accepted"] is False and revoked["accepted_at"] is None
    assert client.get("/api/training/licences").json()["licences"] == [revoked]
    gone = client.delete("/api/training/licences/nothing")
    assert gone.status_code == 404 and gone.json()["code"] == "licence_not_found"


def test_environment_tells_whether_the_licence_of_a_model_is_accepted(tmp_path):
    client, _ = make_client(tmp_path)
    yolo = client.get("/api/training/environment", params={"model": "yolov8n"}).json()
    assert yolo["licence"] == "ultralytics" and yolo["licence_accepted"] is False
    client.post("/api/training/licences/ultralytics/accept", json={"accept": True})
    assert (
        client.get("/api/training/environment", params={"model": "yolov8n"}).json()["licence_accepted"]
        is True
    )
    plain = client.get("/api/training/environment", params={"model": "resnet18"}).json()
    assert plain["licence"] is None and plain["licence_accepted"] is True


def test_the_keypoint_presets_flip_with_the_pairs_of_the_project(tmp_path):
    client = pose_project(tmp_path, {"keypoint_names": ["a", "l", "r"], "keypoint_flip_pairs": [[1, 2]]})
    plain = client.get("/api/training/augmentations", params={"type": "keypoints"}).json()
    assert all(e["name"] != "hflip" for e in plain["kinds"]["keypoints"]["presets"]["standard"])
    named = client.get("/api/training/augmentations", params={"type": "keypoints", "project_id": 1}).json()
    flip = [e for e in named["kinds"]["keypoints"]["presets"]["standard"] if e["name"] == "hflip"]
    assert flip and flip[0]["params"]["flip_pairs"] == [[1, 2]]
    assert client.get("/api/training/augmentations", params={"project_id": 9}).status_code == 404


# -- the model as a grid dimension and the plan of a run (#730) --------------------------------------------


def test_the_catalog_gives_the_limits_of_a_grid(tmp_path):
    client, _ = make_client(tmp_path)
    assert client.get("/api/training/catalog").json()["grid"] == {"max": 50, "warn_at": 40}


def test_catalog_hides_instance_models_for_a_semantic_project(tmp_path):
    client, _ = make_client(tmp_path)
    params = {"type": "segmentation"}
    both = client.get("/api/training/catalog", params=params).json()["models"]
    semantic = client.get("/api/training/catalog", params={**params, "segmentation_mode": "semantic"}).json()
    assert {m["task_kind"] for m in both} == {"semantic", "instance"}
    assert {m["task_kind"] for m in semantic["models"]} == {"semantic"}
    instance = client.get("/api/training/catalog", params={**params, "segmentation_mode": "instance"}).json()
    assert len(instance["models"]) == len(both)
    bad = client.get("/api/training/catalog", params={**params, "segmentation_mode": "x"})
    assert bad.status_code == 400 and bad.json()["code"] == "segmentation_mode_invalid"
    other = client.get("/api/training/catalog", params={"type": "detection", "segmentation_mode": "semantic"})
    assert other.json()["models"] and other.status_code == 200


def _count_installed(self, reads):
    """``installed`` that counts its reads."""
    reads["installed"] += 1
    return {"torch": "2.14.1+cpu"}


def _count_gpu(self, reads):
    """``gpu`` that counts its reads."""
    reads["gpu"] += 1


def test_the_environment_is_read_once_and_the_gpus_once_a_minute(tmp_path, monkeypatch):
    """#1829: the tab asks every time it opens; the packages and nvidia-smi are not run again each time."""
    reads = {"installed": 0, "gpu": 0}

    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(environment.TrainingEnvironment, "installed", partialmethod(_count_installed, reads))
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu", partialmethod(_count_gpu, reads))
    monkeypatch.setattr(environment.TrainingEnvironment, "gpu_count", lambda self: 0)
    client, _ = make_client(tmp_path)
    answers = [client.get("/api/training/environment").json() for _ in range(3)]
    assert answers[0] == answers[2] and answers[0]["exists"] is True
    assert reads == {"installed": 1, "gpu": 1}


def test_the_catalogues_offer_regression_models_and_augmentations(regression):
    client, _ = regression
    models = client.get("/api/training/catalog", params={"type": "regression"}).json()["models"]
    assert models and all(m["id"].startswith("reg_") and m["task_kind"] == "regression" for m in models)
    kinds = client.get("/api/training/augmentations", params={"type": "regression"}).json()["kinds"]
    names = {t["name"] for t in kinds["regression"]["techniques"]}
    assert "hflip" in names and not {"random_resized_crop", "mixup", "cutmix", "random_erasing"} & names
