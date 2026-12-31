"""The saved-models API on a project with no model yet (the full flow is tested with the training runs)."""

from __future__ import annotations

import io
import json
import struct
import zipfile
from pathlib import Path
from typing import Any

import pytest
from api_client import cancel_by_job, make_client, upload
from fastapi.testclient import TestClient
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import signals as preannotate_signals
from activelabel.preannotate.run import PreannotationStore, log_path
from activelabel.training.models.own_models import effective, run_digest
from activelabel.training.models.store import ModelStore
from activelabel.web.api.model import models as models_api
from activelabel.web.core.state import AppState


@pytest.fixture
def env(tmp_path: Path) -> tuple[TestClient, int]:
    client, state = make_client(tmp_path)
    return client, state.store.create("Cats", "", "classification", ["cat"]).id


def test_a_new_project_has_no_models(env: tuple[TestClient, int]) -> None:
    client, pid = env
    assert client.get(f"/api/projects/{pid}/models").json() == {
        "models": [],
        "current": None,
        "evaluating": None,
    }


def test_unknown_model_is_a_404_with_a_code(env: tuple[TestClient, int]) -> None:
    client, pid = env
    for response in (
        client.get(f"/api/projects/{pid}/models/7"),
        client.patch(f"/api/projects/{pid}/models/7", json={"note": "x"}),
        client.post(f"/api/projects/{pid}/models/7/export", json={}),
        client.get(f"/api/projects/{pid}/models/7/download/pytorch"),
        client.get(f"/api/projects/{pid}/models/7/package"),
        client.post(f"/api/projects/{pid}/models/7/export/onnx/cancel"),
    ):
        assert response.status_code == 404, response.text
    assert client.get(f"/api/projects/{pid}/models/7").json()["code"] == "model_not_found"


def test_the_note_has_a_limit_and_unknown_fields_are_refused(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    add_onnx(client, pid)
    url = f"/api/projects/{pid}/models/1"
    assert client.patch(url, json={"note": " ok "}).json()["note"] == "ok"
    too_long = client.patch(url, json={"note": "x" * 501})
    assert (too_long.status_code, too_long.json()["code"], too_long.json()["params"]) == (
        400,
        "note_too_long",
        {"max": 500},
    )
    assert client.patch(url, json={"note": "x" * 500}).status_code == 200
    unknown = client.patch(url, json={"colour": "red"})
    assert unknown.status_code == 422 and client.get(url).json()["note"] == "x" * 500


def test_delete_needs_confirmation(env: tuple[TestClient, int]) -> None:
    """#3864: an unknown model is a 404 first; a real one needs the confirmation, with or without a body."""
    client, pid = env
    url = f"/api/projects/{pid}/models/1"
    assert client.request("DELETE", url, json={}).status_code == 404
    folder = ModelStore(client.app.state.activelabel.store.dir(pid)).path(1)
    folder.mkdir(parents=True)
    (folder / "model.json").write_text('{"number": 1, "model": "resnet18", "task_kind": "classification"}')
    for body in (None, {}):
        response = client.request("DELETE", url, json=body)
        assert (response.status_code, response.json()["code"]) == (400, "confirm_required")


def test_saving_the_weights_of_a_missing_run_is_a_404(env: tuple[TestClient, int]) -> None:
    client, pid = env
    response = client.post(f"/api/projects/{pid}/models", json={"run": 3, "note": ""})
    assert (response.status_code, response.json()["code"]) == (404, "run_not_found")


def test_public_catalog_lists_models_with_the_project_classes(env: tuple[TestClient, int]) -> None:
    client, pid = env
    answer = client.get(f"/api/projects/{pid}/models/public-catalog").json()
    assert answer["project_classes"] == ["cat"]
    assert isinstance(answer["models"], list)


def test_the_public_catalog_can_say_only_how_many_models_it_has(env: tuple[TestClient, int]) -> None:
    """#1765: the screen asks only whether there are public models, not the whole catalog."""
    client, pid = env
    whole = client.get(f"/api/projects/{pid}/models/public-catalog").json()
    assert client.get(f"/api/projects/{pid}/models/public-catalog", params={"count": True}).json() == {
        "count": len(whole["models"])
    }


def test_the_list_gives_a_short_evaluation_and_results_without_matrices() -> None:
    """#1765: the list says only whether a model was evaluated and leaves the confusion matrices out."""
    assert models_api._evaluation_summary(None) == {}
    assert models_api._evaluation_summary({"status": "done", "result": {"map": 1}}) == {
        "status": "done",
        "evaluated": True,
    }
    assert models_api._evaluation_summary({"status": "running"}) == {"status": "running", "evaluated": False}
    on_test = {"status": "done", "result": {"part": "test", "version": 2, "metrics": {"accuracy": 0.5}}}
    assert models_api._evaluation_summary(on_test) == {
        "status": "done",
        "evaluated": True,
        "test": {"version": 2, "metrics": {"accuracy": 0.5}, "images": None},
    }, "#2925: the score on the test part reaches the table"
    on_val = {"status": "done", "result": {"part": "val", "version": 2, "metrics": {"accuracy": 0.5}}}
    assert "test" not in models_api._evaluation_summary(on_val)
    results = {"val": {"accuracy": 0.9, "confusion_matrix": [[1]], "curves": {"all": []}}, "epochs": 3}
    assert models_api._list_results(results) == {"val": {"accuracy": 0.9, "images": 1}, "epochs": 3}, (
        "#4102: the n of the part stays, from the matrix"
    )


def test_the_list_gives_the_training_configuration_of_a_trained_model(tmp_path: Path) -> None:
    """A comparison of two models shows the resize, size and augmentations they were trained with."""
    (tmp_path / "config.yaml").write_text(
        "dataset: 1\nmodel: yolo26n\nparams:\n  resize: letterbox\n  image_size: 320\n", encoding="utf-8"
    )
    assert models_api._config_view(tmp_path, {"resize": "stretch"}) == {
        "params": {"resize": "letterbox", "image_size": 320},
        "augmentations": None,
    }
    (tmp_path / "config.yaml").write_text("dataset: 1\nmodel: yolo26n\n", encoding="utf-8")
    default = models_api._config_view(tmp_path, {"resize": "stretch"})["params"]
    assert default == {"resize": "stretch"}  # the resize the configuration left unset
    assert models_api._config_view(tmp_path / "public", {}) == {}  # a public or own model has none


def test_unknown_public_model_is_a_404(env: tuple[TestClient, int]) -> None:
    client, pid = env
    response = client.post(f"/api/projects/{pid}/models/public", json={"public": "nope", "mapping": {}})
    assert (response.status_code, response.json()["code"]) == (404, "public_model_not_found")


# --- own models (#728) ---

HEADER = json.dumps({"w": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}).encode()
SAFETENSORS = struct.pack("<Q", len(HEADER)) + HEADER + b"\0\0\0\0"


class FakeJob:
    """Stands for the job of the queue a check is: what the cancel route answers."""

    def as_dict(self) -> dict[str, Any]:
        return {"id": "job-1"}


class FakeQueue:
    """Stands for the queue of the runner: a job is accepted and stays queued until it is canceled."""

    def __init__(self) -> None:
        self.on_cancel: Any = None

    def enqueue_tool(self, *args: Any, **kwargs: Any) -> str:
        self.on_cancel = kwargs.get("on_cancel")
        return "job-1"

    def cancel_job(self, job_id: str) -> bool:
        if job_id != "job-1" or self.on_cancel is None:
            return False
        self.on_cancel()
        return True

    def tool_job(self, job_id: str) -> object | None:
        return FakeJob() if job_id == "job-1" else None

    def cancel_tool(self, project_id: int, job_id: str, name: str) -> None:
        pass


def zip_bytes(entries: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()


@pytest.fixture
def own(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, AppState, int]:
    """A classification project (class ``cat``) with no image; the check queue is faked."""
    client, state = make_client(tmp_path)
    queue = FakeQueue()
    monkeypatch.setattr(state.runner, "enqueue_tool", queue.enqueue_tool)
    monkeypatch.setattr(state.runner, "tool_job", queue.tool_job)
    monkeypatch.setattr(state.runner, "cancel_tool", queue.cancel_tool)
    monkeypatch.setattr(state.runner, "cancel_job", queue.cancel_job)
    return client, state, state.store.create("Cats", "", "classification", ["cat"]).id


def with_images(client: TestClient, pid: int, tmp_path: Path) -> None:
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(3)]
    assert upload(client, pid, paths).status_code == 200


def send(client: TestClient, pid: int, name: str = "w.safetensors", data: bytes = SAFETENSORS, **form: str):
    return client.post(
        f"/api/projects/{pid}/models/own", files={"file": (name, data, "application/octet-stream")}, data=form
    )


def add_onnx(client: TestClient, pid: int, **form: str) -> dict[str, Any]:
    response = send(client, pid, "net.onnx", b"onnx", **form)
    assert response.status_code == 200, response.text
    return response.json()


def test_uploading_a_safetensors_file_adds_an_own_model(own: tuple[TestClient, AppState, int]) -> None:
    client, state, pid = own
    response = send(client, pid, licence="MIT", origin="our lab", label="Mine")
    assert response.status_code == 200, response.text
    card = response.json()
    assert (card["number"], card["source"], card["format"]) == (1, "own", "checkpoint")
    assert card["file"] == "weights.safetensors"
    assert (card["label"], card["licence"], card["origin"]) == ("Mine", "MIT", "our lab")
    assert card["original_name"] == "w.safetensors" and card["size"] > 0 and card["current"] is True
    assert (state.store.dir(pid) / "models" / "m1" / "weights.safetensors").read_bytes() == SAFETENSORS


def test_the_check_stays_pending_while_the_project_has_no_image(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, _, pid = own
    assert add_onnx(client, pid)["check"] == {"status": "pending"}


def test_the_check_is_queued_when_the_project_has_images(
    own: tuple[TestClient, AppState, int], tmp_path: Path
) -> None:
    client, _, pid = own
    with_images(client, pid, tmp_path)
    check = add_onnx(client, pid)["check"]
    assert (check["status"], check["job"]) == ("queued", "job-1")


def test_a_hub_id_adds_a_model_without_files(own: tuple[TestClient, AppState, int]) -> None:
    client, state, pid = own
    response = client.post(f"/api/projects/{pid}/models/own", data={"hub": " org/vit-cats "})
    assert response.status_code == 200, response.text
    card = response.json()
    assert (card["format"], card["hub"], card["file"]) == ("hf", "org/vit-cats", None)
    assert card["label"] == "org/vit-cats"
    assert sorted(p.name for p in (state.store.dir(pid) / "models" / "m1").iterdir()) == ["model.json"]


def test_an_ultralytics_oriented_box_model_is_refused_outside_a_segmentation_project(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, state, pid = own
    obb = zip_bytes({"yolo/data.pkl": b"\x80\x02cultralytics.nn.tasks\nOBBModel\n"})
    response = send(client, pid, "obb.pt", obb)
    assert (response.status_code, response.json()["code"]) == (400, "own_model_obb_project")
    assert client.get(f"/api/projects/{pid}/models").json()["models"] == []
    seg = state.store.create("Shapes", "", "segmentation", ["car"]).id
    card = send(client, seg, "obb.pt", obb).json()
    assert (card["format"], card["detected"]["task_kind"]) == ("ultralytics", "obb")


def test_a_zip_of_a_hugging_face_folder_adds_a_model_that_knows_its_categories(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, _, pid = own
    config = {"architectures": ["ViTForImageClassification"], "id2label": {"0": "cat"}}
    data = zip_bytes({"m/config.json": json.dumps(config).encode(), "m/model.safetensors": b"w"})
    card = send(client, pid, "m.zip", data).json()
    assert (card["format"], card["detected"]["task_kind"], card["detected"]["categories"]) == (
        "hf",
        "classification",
        ["cat"],
    )
    listed = client.get(f"/api/projects/{pid}/models").json()["models"][0]
    assert listed["blocker"] == "check"  # the kind and the categories are known: only the check is missing


def test_sending_neither_a_file_nor_a_hub_id_is_refused(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    for response in (
        client.post(f"/api/projects/{pid}/models/own", data={"label": "x"}),
        client.post(f"/api/projects/{pid}/models/own", data={"hub": "  "}),
    ):
        assert (response.status_code, response.json()["code"]) == (400, "own_model_no_file")


@pytest.mark.parametrize(
    ("name", "data", "code"),
    [
        ("w.safetensors", b"not a safetensors file", "own_model_unreadable"),
        ("m.zip", b"not a zip", "own_model_unreadable"),
        ("m.zip", zip_bytes({"../x.json": b"{}", "config.json": b"{}"}), "own_model_zip_unsafe"),
        ("m.zip", zip_bytes({"config.json": b"{}", "model.py": b"x"}), "own_model_zip_file_type"),
        ("m.zip", zip_bytes({"config.json": b"{}"}), "own_model_zip_not_hf"),
        ("evil.py", b"print(1)", "own_model_file_type"),
        ("empty.onnx", b"", "own_model_empty"),
    ],
)
def test_a_refused_upload_is_a_400_with_its_code_and_leaves_nothing_behind(
    own: tuple[TestClient, AppState, int], name: str, data: bytes, code: str
) -> None:
    client, state, pid = own
    response = send(client, pid, name, data)
    assert (response.status_code, response.json()["code"]) == (400, code), response.text
    models = state.store.dir(pid) / "models"
    assert not models.exists() or list(models.iterdir()) == []  # no .upload-* folder, no model
    assert client.get(f"/api/projects/{pid}/models").json()["models"] == []


def test_a_bad_hub_id_is_refused(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    response = client.post(f"/api/projects/{pid}/models/own", data={"hub": "no-slash"})
    assert (response.status_code, response.json()["code"]) == (400, "own_model_hub_id")


def test_a_successful_upload_leaves_only_the_model_in_the_folder(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, state, pid = own
    send(client, pid)
    names = sorted(p.name for p in (state.store.dir(pid) / "models").iterdir())
    assert names == ["counter.json", "current.json", "m1"]


def test_the_list_says_what_blocks_an_own_model(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    add_onnx(client, pid)
    card = client.get(f"/api/projects/{pid}/models").json()["models"][0]
    assert card["blocker"] == "settings" and card["kinds"] == ["classification"]
    # the only kind an ONNX model can have in a classification project is taken as detected
    assert card["settings"]["task_kind"] == "classification" and card["settings"]["categories"] == []
    assert card["suggested"] == {} and card["check"] == {"status": "pending"}


def test_the_list_suggests_the_project_classes_for_matching_categories(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, _, pid = own
    number = add_onnx(client, pid)["number"]
    body = {"task_kind": "classification", "categories": ["Cat", "dog"]}
    assert client.patch(f"/api/projects/{pid}/models/{number}/own", json=body).status_code == 200
    card = client.get(f"/api/projects/{pid}/models").json()["models"][0]
    assert card["suggested"] == {"Cat": "cat"} and card["blocker"] == "check"


def test_the_list_of_other_models_has_no_own_fields(own: tuple[TestClient, AppState, int]) -> None:
    client, state, pid = own
    ModelStore(state.store.dir(pid)).add_own({"source": "trained", "model": "resnet18"}, None)
    card = client.get(f"/api/projects/{pid}/models").json()["models"][0]
    assert "blocker" not in card and "kinds" not in card


def test_a_kind_the_project_does_not_have_is_refused(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    number = add_onnx(client, pid)["number"]
    response = client.patch(f"/api/projects/{pid}/models/{number}/own", json={"task_kind": "detection"})
    assert (response.status_code, response.json()["code"]) == (400, "own_model_kind")


def test_the_mapping_is_saved_with_the_project_classes_it_reaches(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, _, pid = own
    number = add_onnx(client, pid)["number"]
    url = f"/api/projects/{pid}/models/{number}/own"
    body = {
        "task_kind": "classification",
        "categories": ["kitty", "dog"],
        "mapping": {"kitty": "cat", "dog": ""},
    }
    card = client.patch(url, json=body).json()
    assert card["mapping"] == {"kitty": "cat"} and card["classes"] == ["cat"]
    bad = client.patch(url, json={"mapping": {"kitty": "tiger"}})
    assert (bad.status_code, bad.json()["code"]) == (400, "mapping_unknown_class")


def set_done(state: AppState, pid: int, number: int) -> None:
    """Mark the check of a model as done with the settings it has now."""
    store = ModelStore(state.store.dir(pid))
    store.set_check(number, status="done", digest=run_digest(effective(store.get(number))))


def test_changing_the_categories_asks_for_a_new_check(own: tuple[TestClient, AppState, int]) -> None:
    client, state, pid = own
    number = add_onnx(client, pid)["number"]
    url = f"/api/projects/{pid}/models/{number}/own"
    client.patch(url, json={"task_kind": "classification", "categories": ["cat"]})
    set_done(state, pid, number)
    assert client.patch(url, json={"licence": "MIT", "label": "x"}).json()["check"]["status"] == "done"
    check = client.patch(url, json={"categories": ["cat", "dog"]}).json()["check"]
    assert (check["status"], check["digest"]) == ("pending", "")


def test_changing_how_it_runs_is_refused_while_the_check_runs(own: tuple[TestClient, AppState, int]) -> None:
    client, state, pid = own
    number = add_onnx(client, pid)["number"]
    ModelStore(state.store.dir(pid)).set_check(number, status="running", job="job-1")
    response = client.patch(f"/api/projects/{pid}/models/{number}/own", json={"categories": ["cat"]})
    assert (response.status_code, response.json()["code"]) == (409, "own_check_running")


def test_the_settings_of_a_model_that_is_not_own_or_unknown_are_refused(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, state, pid = own
    ModelStore(state.store.dir(pid)).add_own({"source": "trained", "model": "resnet18"}, None)
    other = client.patch(f"/api/projects/{pid}/models/1/own", json={"licence": "MIT"})
    assert (other.status_code, other.json()["code"]) == (400, "own_model_not_own")
    unknown = client.patch(f"/api/projects/{pid}/models/9/own", json={"licence": "MIT"})
    assert (unknown.status_code, unknown.json()["code"]) == (404, "model_not_found")


def test_an_own_model_cannot_be_downloaded(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    number = add_onnx(client, pid)["number"]
    for kind in ("pytorch", "onnx"):
        response = client.get(f"/api/projects/{pid}/models/{number}/download/{kind}")
        assert (response.status_code, response.json()["code"]) == (404, "own_model_no_download")


def test_a_check_cannot_start_without_images(own: tuple[TestClient, AppState, int]) -> None:
    client, _, pid = own
    number = add_onnx(client, pid)["number"]
    response = client.post(f"/api/projects/{pid}/models/{number}/check")
    assert (response.status_code, response.json()["code"]) == (400, "own_check_no_images")


def test_a_check_is_queued_once_and_can_be_cancelled(
    own: tuple[TestClient, AppState, int], tmp_path: Path
) -> None:
    client, _, pid = own
    number = add_onnx(client, pid)["number"]
    with_images(client, pid, tmp_path)
    queued = client.post(f"/api/projects/{pid}/models/{number}/check")
    assert queued.status_code == 200, queued.text
    assert queued.json()["check"]["status"] == "queued"
    again = client.post(f"/api/projects/{pid}/models/{number}/check")
    assert (again.status_code, again.json()["code"]) == (409, "own_check_running")
    assert cancel_by_job(client, f"/api/projects/{pid}/models/{number}", "check")["status"] == "cancelled"


def test_checking_a_model_that_is_not_own_or_unknown_is_refused(
    own: tuple[TestClient, AppState, int],
) -> None:
    client, state, pid = own
    ModelStore(state.store.dir(pid)).add_own({"source": "trained", "model": "resnet18"}, None)
    other = client.post(f"/api/projects/{pid}/models/1/check")
    assert (other.status_code, other.json()["code"]) == (400, "own_model_not_own")
    assert client.post(f"/api/projects/{pid}/models/9/check").status_code == 404


class ToolState:
    """A heat-map or batch-prediction job as its lifecycle reads it."""

    def __init__(self, status: str, model: int) -> None:
        self.entry = {"status": status, "model": model}

    def state(self, runner: object) -> dict[str, Any]:
        return self.entry


@pytest.mark.parametrize("tool", ["gradcam", "batch_predict"])
def test_a_model_with_heat_maps_or_a_batch_prediction_running_cannot_be_deleted(
    own: tuple[TestClient, AppState, int], monkeypatch: pytest.MonkeyPatch, tool: str
) -> None:
    """#1759: Delete refuses the model while heat maps or a batch prediction use it, not another model."""
    client, _, pid = own
    add_onnx(client, pid)
    jobs = {"gradcam": ToolState("done", 1), "batch_predict": ToolState("done", 1)}
    for name, job in jobs.items():
        monkeypatch.setattr(getattr(models_api, name), "lifecycle", lambda project_dir, job=job: job)
    jobs[tool].entry = {"status": "running", "model": 2}
    url = f"/api/projects/{pid}/models/1"
    assert models_api._in_use(own[1], pid, 1) is False
    jobs[tool].entry = {"status": "queued", "model": 1}
    refused = client.request("DELETE", url, json={"confirm": True})
    assert (refused.status_code, refused.json()["code"]) == (409, "model_in_use")
    jobs[tool].entry = {"status": "done", "model": 1}
    assert client.request("DELETE", url, json={"confirm": True}).status_code == 200


def test_deleting_a_model_removes_its_pre_annotation_runs_and_their_files(
    own: tuple[TestClient, AppState, int],
) -> None:
    """#1828: no log, confidence summary or history of the deleted model's runs stays; others stay."""
    client, state, pid = own
    add_onnx(client, pid)
    add_onnx(client, pid)
    project_dir = state.store.dir(pid)
    runs = PreannotationStore(project_dir)
    mine, other = runs.create(model=1, status="done"), runs.create(model=2, status="done")
    for run in (mine, other):
        preannotate_signals.save(project_dir, run["number"], "classification", 0.5, {"a": {"p1": 0.9}})
        log_path(project_dir, run["number"]).write_text("log", encoding="utf-8")
    deleted = client.request("DELETE", f"/api/projects/{pid}/models/1", json={"confirm": True})
    assert deleted.status_code == 200, deleted.text
    assert [r["number"] for r in runs.list()] == [other["number"]]
    assert sorted(p.name for p in (project_dir / "preannotations").iterdir()) == [
        f"p{other['number']}.log",
        f"p{other['number']}.signals.json",
    ]


def test_a_queued_export_lists_its_place_and_can_be_cancelled(own: tuple[TestClient, AppState, int]) -> None:
    """#1759: the list says where a queued export waits; canceling it marks it canceled."""
    client, state, pid = own
    add_onnx(client, pid)
    ModelStore(state.store.dir(pid)).set_export(1, "onnx", status="queued", job="gone")
    listed = client.get(f"/api/projects/{pid}/models").json()["models"][0]["exports"]["onnx"]
    assert listed["status"] == "queued" and listed["position"] is None
    cancelled = client.post(f"/api/projects/{pid}/models/1/export/onnx/cancel")
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["exports"]["onnx"]["status"] == "cancelled"


def test_the_list_can_read_only_some_models(own: tuple[TestClient, AppState, int]) -> None:
    """#1765: while a model is busy the screen reads only that one again."""
    client, _, pid = own
    add_onnx(client, pid)
    add_onnx(client, pid)
    url = f"/api/projects/{pid}/models"
    assert {m["number"] for m in client.get(url).json()["models"]} == {1, 2}
    assert [m["number"] for m in client.get(url, params={"numbers": "2"}).json()["models"]] == [2]
    assert all(m["evaluation"] == {} for m in client.get(url).json()["models"])


def test_the_list_says_how_many_images_wait_for_review_of_each_model(
    own: tuple[TestClient, AppState, int], tmp_path: Path
) -> None:
    """#1808: deleting a model warns about its suggestions still to review."""
    client, state, pid = own
    with_images(client, pid, tmp_path)
    number = add_onnx(client, pid)["number"]
    ids = [r.id for r in state.manifest(pid).active()]
    images = {ids[0]: [Label("cat", score=0.9, model=f"m{number}")], ids[1]: [Label("cat")]}
    save_annotations(state.store.dir(pid), AnnotationSet(Task.CLASSIFICATION, ["cat"], images, {}))
    (model,) = client.get(f"/api/projects/{pid}/models").json()["models"]
    assert model["pending_images"] == 1
