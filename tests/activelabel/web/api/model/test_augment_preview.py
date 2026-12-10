import json
from pathlib import Path

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment import setup as environment
from activelabel.training.runs import augment_preview

URL = "/api/projects/1/training/augmentation-preview"
BODY = {"dataset": 1, "model": "keypointrcnn_resnet50_fpn", "augmentation": "standard", "seed": 4}


def fake_worker(calls, answer=None):
    """A stand-in for the preview worker: records the spec, writes its pictures and prints ``done``."""
    return lambda cmd, timeout: _answer(calls, cmd, answer)


def _answer(calls, cmd, answer):
    spec = json.loads(Path(cmd[2]).read_text(encoding="utf-8"))
    calls.append((cmd, spec))
    if answer is not None:
        return 1, answer
    out = Path(spec["output_dir"])
    out.mkdir(parents=True)
    files = [f"variant_{i}.jpg" for i in range(spec["count"] + 1)]
    for name in files:
        (out / name).write_bytes(b"jpeg")
    results = {"files": files, "objects": [1] * len(files), "skipped": []}
    return 0, "noise\n" + json.dumps({"event": "done", "results": results}) + "\n"


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A pose project (left/right pairs 1-2) with a dataset version; the environment exists."""
    test_client, state = make_client(tmp_path)
    state.store.create("P", "", "keypoints", ["a"], ("nose", "left", "right"), [[1, 2]])
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    assert upload(test_client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    pose = Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1, 0.1, 2], [0.2, 0.2, 2], [0.3, 0.3, 2]])
    save_annotations(state.store.dir(1), AnnotationSet(Task.KEYPOINTS, ["a"], {i: [pose] for i in ids}, {}))
    assert test_client.post("/api/projects/1/datasets", json={}).status_code == 200
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(environment.TrainingEnvironment, "missing", lambda self, packages: [])
    calls = []
    monkeypatch.setattr(augment_preview.shell, "capture", fake_worker(calls))
    return test_client, calls


def test_the_preview_gets_the_image_and_techniques_a_run_would(client):
    test_client, calls = client
    response = test_client.post(URL, json=BODY)
    assert response.status_code == 200, response.text
    data = response.json()
    cmd, spec = calls[0]
    assert cmd[1].endswith("augment_preview.py")
    assert spec["kind"] == "keypoints" and spec["num_keypoints"] == 3 and spec["seed"] == 4
    assert spec["item"]["objects"][0]["keypoints"] == [[0.1, 0.1, 2], [0.2, 0.2, 2], [0.3, 0.3, 2]]
    flip = [e for e in spec["augmentations"] if e["name"] == "hflip"]
    assert flip and flip[0]["params"]["flip_pairs"] == [[1, 2]]  # the version's pairs, as in a run
    assert len(data["pictures"]) == augment_preview.COUNT + 1
    assert data["pictures"][0].startswith("data:image/jpeg;base64,")
    assert data["objects"] == [1] * (augment_preview.COUNT + 1)
    assert "hflip" in data["techniques"]
    assert data["image"] in Path(spec["item"]["path"]).stem


def test_a_redraw_can_keep_the_image(client):
    test_client, calls = client
    first = test_client.post(URL, json=BODY).json()["image"]
    again = test_client.post(URL, json={**BODY, "seed": 99, "image": first}).json()
    assert again["image"] == first
    assert calls[1][1]["seed"] == 99


def test_a_custom_list_is_checked(client):
    test_client, calls = client
    custom = {
        **BODY,
        "augmentation": "custom",
        "augmentations": [{"name": "rotation", "params": {"degrees": 5}}],
    }
    assert test_client.post(URL, json=custom).status_code == 200
    assert [e["name"] for e in calls[0][1]["augmentations"]] == ["rotation"]
    bad = test_client.post(URL, json={**BODY, "augmentation": "custom"})
    assert bad.status_code == 400 and bad.json()["code"] == "augmentation_custom_needs_list"


def test_without_the_environment_nothing_is_installed(client, monkeypatch):
    test_client, calls = client
    monkeypatch.setattr(environment.TrainingEnvironment, "exists", lambda self: False)
    response = test_client.post(URL, json=BODY)
    assert response.status_code == 409
    assert response.json()["code"] == "augment_preview_env_missing"
    assert response.json()["params"]["missing"] == list(augment_preview.PACKAGES)
    assert calls == []


@pytest.mark.parametrize(
    ("change", "status", "code"),
    [
        ({"dataset": 7}, 404, "dataset_not_found"),
        ({"model": "nope"}, 404, "model_not_found"),
        ({"model": "yolo11n-pose"}, 400, "augment_preview_own_engine"),
    ],
)
def test_what_cannot_be_previewed_is_refused(client, change, status, code):
    test_client, calls = client
    response = test_client.post(URL, json={**BODY, **change})
    assert response.status_code == status and response.json()["code"] == code
    assert calls == []


def test_a_failing_worker_says_why(client, monkeypatch):
    test_client, calls = client
    error = json.dumps({"event": "error", "message": "out of memory"})
    monkeypatch.setattr(augment_preview.shell, "capture", fake_worker(calls, error))
    response = test_client.post(URL, json=BODY)
    assert response.status_code == 400
    assert response.json()["code"] == "augment_preview_failed"
    assert response.json()["params"]["reason"] == "out of memory"
