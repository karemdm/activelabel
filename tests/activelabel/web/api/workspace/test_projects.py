"""Tests of the projects endpoints (``activelabel.web.api.workspace.projects``)."""

import json
import tempfile
import threading
from functools import partial
from pathlib import Path

import pytest
from api_client import make_client, make_projects, upload
from races import PausesHere, start, start_blocked
from sample_images import make_image
from training_api_cases import training_project

from activelabel.core.storage import read_json, write_json
from activelabel.fiftyone_bridge.names import record_name
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    load_annotations,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.training.models.store import ModelStore
from activelabel.web.api.model import weights_cache as weights_cache_api
from activelabel.web.api.workspace import history
from activelabel.web.api.workspace import projects as projects_api
from activelabel.web.core import project_overview
from activelabel.web.core.api_common import OFFSET_MAX
from activelabel.workspace.tasks_store import TaskStore


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def setup(tmp_path, task="segmentation", with_labels=True):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    upload(client, 1, paths)
    ids = [r.id for r in state.manifest(1).all()]
    if with_labels:
        images = {
            ids[0]: [Label("cat", bbox=[0.1, 0.1, 0.4, 0.3], polygons=[POLY]), Label("dog", polygons=[POLY])],
            ids[1]: [Label("cat", polygons=[POLY])],
            ids[2]: [],
        }
        gt = AnnotationSet(Task(task), ["cat", "dog"], images, {"format": "coco"})
        save_annotations(state.store.dir(1), gt)
    return client, state, ids


POLY = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.4]]


def test_project_lifecycle(tmp_path):
    client, _ = make_client(tmp_path)
    created = client.post("/api/projects", json={"name": "Cats", "task": "detection", "classes": ["cat"]})
    assert created.status_code == 200
    project = created.json()
    assert project["id"] == 1 and project["steps"] == {
        "images": "empty",
        "annotations": "none",
        "curation": "not_analyzed",
    }
    assert client.post("/api/projects", json={"name": "cats", "task": "detection"}).status_code == 409
    assert client.post("/api/projects", json={"name": "X", "task": "nope"}).status_code == 422
    changed = client.patch("/api/projects/1", json={"description": "d", "task": "segmentation"}).json()
    assert changed["task"] == "segmentation" and changed["description"] == "d"
    assert client.get("/api/projects/99").status_code == 404
    wrong = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Dogs"})
    assert wrong.status_code == 400
    deleted = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).json()
    assert deleted["deleted"] == 1 and deleted["trash"].startswith("1-")
    assert client.get("/api/projects").json() == []


def test_4079_the_geometry_limits_are_changed_by_patch_and_a_wrong_one_is_refused_with_a_code(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    changed = client.patch(
        "/api/projects/1", json={"geometry_limits": {"min_area": 0.001, "duplicate_iou": 0.9}}
    )
    assert changed.status_code == 200 and changed.json()["geometry_limits"] == {"min_area": 0.001}
    refused = client.patch("/api/projects/1", json={"geometry_limits": {"min_area": None}})
    assert refused.status_code == 400 and refused.json()["code"] == "geometry_limits_invalid"
    assert client.get("/api/projects/1").json()["geometry_limits"] == {"min_area": 0.001}


def test_a_field_the_route_does_not_know_is_a_422_that_names_it(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    refused = client.patch("/api/projects/1", json={"nmae": "x"})
    assert refused.status_code == 422 and refused.json()["code"] == "validation_error"
    assert "nmae" in refused.json()["detail"] and "Unknown field" in refused.json()["detail"]
    assert client.get("/api/projects/1").json()["name"] == "Cats"
    typo = client.post("/api/projects/1/datasets", json={"trian": 50, "val": 25, "test": 25})
    assert typo.status_code == 422 and "trian" in typo.json()["detail"]
    assert client.get("/api/projects/1/datasets").json()["versions"] == []


def test_deleting_a_project_keeps_its_folder_and_fiftyone_dataset_in_the_trash(tmp_path, monkeypatch):
    """#1911: the delete moves the project to the trash; nothing is removed, FiftyOne is not touched."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    record_name(state.store.dir(1), "activelabel-1-abc12345")
    deleted = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).json()
    assert not state.store.dir(1).exists() and state.jobs.list(1) == []
    kept = state.store.deleted_dir / deleted["trash"]
    assert read_json(kept / "fiftyone.json") == {"dataset": "activelabel-1-abc12345"}


def test_a_class_renamed_by_its_case_is_renamed_in_the_saved_models_too():
    """Class ``cat`` to ``Cat`` (#521): the model card follows, its weights are not touched."""
    with tempfile.TemporaryDirectory() as folder:
        client, state = make_client(Path(folder))
        client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog"]})
        models = ModelStore(state.store.dir(1))
        models.path(1).mkdir(parents=True)
        write_json(
            models.path(1) / "model.json", {"number": 1, "created": "t", "run": 1, "classes": ["cat", "dog"]}
        )
        assert client.patch("/api/projects/1", json={"classes": ["cat", "dog", "bird"]}).status_code == 200
        assert models.get(1)["classes"] == ["cat", "dog"]  # a new class changes nothing
        assert client.patch("/api/projects/1", json={"classes": ["Cat", "dog", "bird"]}).status_code == 200
        card = models.get(1)
        assert card["classes"] == ["Cat", "dog"] and card["trained_classes"] == ["cat", "dog"]


def test_keypoint_schema_is_set_when_creating_and_changed_by_patch(tmp_path):
    client, _ = make_client(tmp_path)
    body = {"name": "Poses", "task": "keypoints", "keypoint_names": ["nose", "left_eye", "right_eye"]}
    made = client.post("/api/projects", json=body).json()
    assert made["keypoint_names"] == ["nose", "left_eye", "right_eye"]
    assert made["keypoint_flip_pairs"] is None and made["keypoint_skeleton"] == []
    patch = {"keypoint_flip_pairs": [[1, 2]], "keypoint_skeleton": [[0, 1], [0, 2]]}
    done = client.patch("/api/projects/1", json=patch).json()
    assert done["keypoint_flip_pairs"] == [[1, 2]] and done["keypoint_skeleton"] == [[0, 1], [0, 2]]
    assert client.patch("/api/projects/1", json={"description": "x"}).json()["keypoint_flip_pairs"] == [
        [1, 2]
    ]
    cleared = client.patch("/api/projects/1", json={"keypoint_flip_pairs": None}).json()
    assert cleared["keypoint_flip_pairs"] is None  # null is a value: the pairs are not defined again
    assert (
        client.patch("/api/projects/1", json={"keypoint_flip_pairs": []}).json()["keypoint_flip_pairs"] == []
    )
    assert client.get("/api/projects/1").json()["keypoint_names"] == ["nose", "left_eye", "right_eye"]


def test_a_bad_keypoint_schema_is_refused_with_a_code(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Poses", "task": "keypoints", "keypoint_names": ["a", "b"]})
    wrong = client.patch("/api/projects/1", json={"keypoint_flip_pairs": [[0, 5]]})
    assert wrong.status_code == 400 and wrong.json()["code"] == "keypoint_pairs_invalid"
    twice = client.patch("/api/projects/1", json={"keypoint_names": ["a", "A"]})
    assert twice.status_code == 400 and twice.json()["code"] == "keypoint_name_repeated"
    created = client.post(
        "/api/projects",
        json={"name": "B", "task": "keypoints", "keypoint_names": ["a"], "keypoint_skeleton": [[0, 1]]},
    )
    assert created.status_code == 400 and created.json()["code"] == "keypoint_skeleton_invalid"


def test_label_attributes_are_created_changed_and_returned(tmp_path):
    """#702: attributes go in with the project, are checked (400 with the code) and come back."""
    client, _ = make_client(tmp_path)
    attributes = [{"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["car"]}]
    created = client.post(
        "/api/projects",
        json={"name": "Cars", "task": "detection", "classes": ["car"], "attributes": attributes},
    )
    assert created.status_code == 200
    stored = created.json()["attributes"]
    assert [(a["name"], a["type"], a["default"], a["classes"]) for a in stored] == [
        ("color", "choice", "red", ["car"])
    ]
    assert client.get("/api/projects/1").json()["attributes"] == stored
    assert [p["attributes"] for p in client.get("/api/projects").json()] == [stored]
    changed = client.patch("/api/projects/1", json={"attributes": [{"name": "ok", "type": "bool"}]})
    assert changed.status_code == 200 and [a["name"] for a in changed.json()["attributes"]] == ["ok"]
    assert client.patch("/api/projects/1", json={"description": "d"}).json()["attributes"][0]["name"] == "ok"
    assert client.patch("/api/projects/1", json={"attributes": []}).json()["attributes"] == []


def test_a_project_without_attributes_has_an_empty_list(tmp_path):
    client, _ = make_client(tmp_path)
    created = client.post("/api/projects", json={"name": "Cats", "task": "detection"}).json()
    assert created["attributes"] == []


def test_bad_attributes_are_answered_with_a_400_and_the_code(tmp_path):
    client, _ = make_client(tmp_path)
    bad = {"name": "Cars", "task": "detection", "attributes": [{"name": "label", "type": "text"}]}
    answer = client.post("/api/projects", json=bad)
    assert answer.status_code == 400 and answer.json()["code"] == "attribute_name_reserved"
    assert client.get("/api/projects").json() == []
    client.post("/api/projects", json={"name": "Cars", "task": "detection"})
    answer = client.patch("/api/projects/1", json={"attributes": [{"name": "a", "type": "choice"}]})
    assert answer.status_code == 400 and answer.json()["code"] == "attribute_options_missing"
    assert client.get("/api/projects/1").json()["attributes"] == []


def test_changing_the_task_of_a_project_without_labels_rewrites_the_saved_task(tmp_path):
    client, state = setup_project(tmp_path)  # detection
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat"], {}, {}))  # no images in it
    assert client.patch("/api/projects/1", json={"task": "classification"}).status_code == 200
    assert load_annotations(state.store.dir(1)).task is Task.CLASSIFICATION


def test_task_change_without_decision_is_409(tmp_path):
    client, state, _ = setup(tmp_path)
    response = client.patch("/api/projects/1", json={"task": "detection"})
    assert response.status_code == 409
    body = response.json()
    assert body["code"] == "task_change_annotations"
    assert body["detail"] == (
        "This project has annotations for Segmentation (2 images). "
        "Changing the task to Detection needs a decision about them."
    )
    assert body["params"] == {
        "from_task": "segmentation",
        "to_task": "detection",
        "images": 2,
        "labels": 3,
        "options": ["convert", "discard"],
    }
    assert client.get("/api/projects/1").json()["task"] == "segmentation"
    assert load_annotations(state.store.dir(1)).task is Task.SEGMENTATION


def test_conversion_impossible_offers_only_discard(tmp_path):
    client, _, _ = setup(tmp_path)
    params = client.patch("/api/projects/1", json={"task": "keypoints"}).json()["params"]
    assert params["options"] == ["discard"]
    bad = client.patch("/api/projects/1", json={"task": "keypoints", "annotations": "convert"})
    assert bad.status_code == 400
    assert client.get("/api/projects/1").json()["task"] == "segmentation"


def test_convert(tmp_path):
    client, state, ids = setup(tmp_path)
    response = client.patch("/api/projects/1", json={"task": "classification", "annotations": "convert"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["task"] == "classification"
    assert body["annotations_result"] == {"action": "convert", "images": 2, "labels": 2}
    saved = load_annotations(state.store.dir(1))
    assert saved.task is Task.CLASSIFICATION and saved.source["converted_from"] == "segmentation"
    assert [lb.label for lb in saved.images[ids[0]]] == ["cat"]
    assert body["steps"]["annotations"] == "loaded"


def test_discard_keeps_a_backup(tmp_path):
    client, state, _ = setup(tmp_path)
    response = client.patch("/api/projects/1", json={"task": "keypoints", "annotations": "discard"})
    assert response.status_code == 200
    body = response.json()
    assert body["annotations_result"] == {"action": "discard", "images": 2, "labels": 3}
    assert body["steps"]["annotations"] == "none"
    folder = state.store.dir(1)
    assert load_annotations(folder) is None
    backups = list(folder.glob("annotations.*.bak.json"))
    assert len(backups) == 1 and read_json(backups[0])["task"] == "segmentation"


def test_no_decision_needed_without_ground_truth(tmp_path):
    client, _, _ = setup(tmp_path, with_labels=False)
    response = client.patch("/api/projects/1", json={"task": "detection"})
    assert response.status_code == 200 and "annotations_result" not in response.json()


def test_no_decision_needed_when_the_task_does_not_change(tmp_path):
    client, state, _ = setup(tmp_path)
    ok = client.patch("/api/projects/1", json={"name": "Renamed", "annotations": "discard"})
    assert ok.status_code == 200 and "annotations_result" not in ok.json()
    assert load_annotations(state.store.dir(1)) is not None
    same = client.patch("/api/projects/1", json={"task": "segmentation"})
    assert same.status_code == 200


def test_removing_used_classes_needs_a_decision(tmp_path):
    client, state, _ = setup(tmp_path)
    response = client.patch("/api/projects/1", json={"classes": ["Cat"]})
    assert response.status_code == 409
    assert response.json() == {
        "detail": "The class dog is used by 1 annotations in 1 images.",
        "code": "classes_in_use",
        "params": {
            "classes": [{"name": "dog", "labels": 1, "images": 1}],
            "options": ["remove_annotations"],
        },
    }
    assert load_annotations(state.store.dir(1)).images and not list(state.store.dir(1).glob("*.bak.json"))
    assert client.get("/api/projects/1").json()["classes"] == []


def test_class_names_are_validated_before_the_classes_in_use(tmp_path):
    client, _, _ = setup(tmp_path)
    response = client.patch("/api/projects/1", json={"classes": ["Cat", "x" * 300]})
    assert response.status_code == 400 and response.json()["code"] == "class_name_too_long"


def test_remove_class_annotations(tmp_path):
    client, state, ids = setup(tmp_path)
    response = client.patch(
        "/api/projects/1", json={"classes": ["cat"], "classes_action": "remove_annotations"}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["classes"] == ["cat"] and body["classes_result"] == {"removed_labels": 1, "images": 1}
    saved = load_annotations(state.store.dir(1))
    assert [lb.label for lb in saved.images[ids[0]]] == ["cat"]
    assert len(list(state.store.dir(1).glob("annotations.*.bak.json"))) == 1


def test_adding_or_reordering_classes_needs_no_decision(tmp_path):
    client, _, _ = setup(tmp_path)
    ok = client.patch("/api/projects/1", json={"classes": ["dog", "cat", "bird"]})
    assert ok.status_code == 200 and "classes_result" not in ok.json()


def test_task_decision_comes_before_classes(tmp_path):
    client, _, _ = setup(tmp_path)
    body = client.patch("/api/projects/1", json={"task": "detection", "classes": ["cat"]}).json()
    assert body["code"] == "task_change_annotations"


def test_project_update_waits_for_running_jobs_and_keeps_annotations(tmp_path):
    client, state, _ = setup(tmp_path)
    release = threading.Event()
    state.jobs.submit(1, "slow", lambda progress: release.wait(5) and {})
    try:
        r = client.patch("/api/projects/1", json={"task": "detection", "annotations": "discard"})
        assert r.status_code == 409
        assert load_annotations(state.store.dir(1)) is not None
    finally:
        release.set()


def test_a_project_deleted_by_another_request_meanwhile_answers_404(tmp_path, monkeypatch):
    """#989: of two DELETEs at once, the second found the project gone inside the store and answered 500."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    monkeypatch.setattr(state, "busy", lambda *args: state.store.delete(1))
    answer = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"})
    assert answer.status_code == 404 and answer.json()["code"] == "project_not_found"


def test_a_deleted_project_leaves_nothing_kept_in_memory(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    folder = state.store.dir(1)
    assert client.get("/api/projects/1").status_code == 200
    assert client.get("/api/activity/history").status_code == 200
    assert folder in project_overview._KEPT and folder / "runs" in history._RUNS_KEPT
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).status_code == 200
    assert folder not in project_overview._KEPT and folder / "runs" not in history._RUNS_KEPT


def test_a_job_queued_while_a_project_is_being_deleted_waits_for_the_delete(tmp_path, monkeypatch):
    """#1585: the delete checks that the project is idle and deletes it as one step."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    deleting, go_on, errors = threading.Event(), threading.Event(), []

    # the delete stops after its check, before it deletes
    monkeypatch.setattr(state, "busy", PausesHere(deleting, go_on))
    answers = []
    delete = start(
        lambda: answers.append(client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"})),
        errors,
    )
    assert deleting.wait(5)
    submit = start_blocked(lambda: state.jobs.submit_if_idle(1, "sync_plan", lambda progress: {}), errors)
    go_on.set()
    delete.join(5)
    submit.join(5)
    assert not errors and answers[0].status_code == 200
    assert not state.store.dir(1).exists()


def test_delete_is_refused_with_busy_when_a_job_was_queued_first(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    release = threading.Event()
    state.jobs.submit_if_idle(1, "sync_plan", lambda progress: release.wait(5) and {})
    answer = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"})
    release.set()
    assert answer.status_code == 409 and answer.json()["code"] == "busy"


def _segmentation_project(tmp_path, **body):
    client, state = make_client(tmp_path)
    created = client.post("/api/projects", json={"name": "P", "task": "segmentation", **body})
    return client, state, created


def _instance_model(state):
    models = ModelStore(state.store.dir(1))
    models.path(1).mkdir(parents=True)
    write_json(
        models.path(1) / "model.json", {"number": 1, "created": "t", "run": 1, "task_kind": "instance"}
    )


def test_segmentation_mode_defaults_to_instance_and_is_set_on_creation(tmp_path):
    client, _, created = _segmentation_project(tmp_path)
    assert created.json()["segmentation_mode"] == "instance"
    semantic = client.post(
        "/api/projects", json={"name": "S", "task": "segmentation", "segmentation_mode": "semantic"}
    )
    assert semantic.json()["segmentation_mode"] == "semantic"
    assert client.get("/api/projects/2").json()["segmentation_mode"] == "semantic"
    other = client.post("/api/projects", json={"name": "D", "task": "detection"})
    assert other.json()["segmentation_mode"] is None


def test_segmentation_mode_is_validated_on_creation_and_change(tmp_path):
    client, _, _ = _segmentation_project(tmp_path)
    bad = client.post(
        "/api/projects", json={"name": "B", "task": "segmentation", "segmentation_mode": "panoptic"}
    )
    assert bad.status_code == 400 and bad.json()["code"] == "segmentation_mode_invalid"
    assert bad.json()["params"]["choices"] == ["instance", "semantic"]
    wrong = client.post(
        "/api/projects", json={"name": "W", "task": "detection", "segmentation_mode": "semantic"}
    )
    assert wrong.status_code == 400 and wrong.json()["code"] == "segmentation_mode_wrong_task"
    assert [p["name"] for p in client.get("/api/projects").json()] == ["P"]  # nothing was created
    patch = client.patch("/api/projects/1", json={"segmentation_mode": "panoptic"})
    assert patch.status_code == 400 and patch.json()["code"] == "segmentation_mode_invalid"
    client.post("/api/projects", json={"name": "D", "task": "detection"})
    refused = client.patch("/api/projects/2", json={"segmentation_mode": "semantic"})
    assert refused.status_code == 400 and refused.json()["code"] == "segmentation_mode_wrong_task"


def test_a_project_file_without_the_mode_reads_as_instance(tmp_path):
    client, state, _ = _segmentation_project(tmp_path)
    path = state.store.dir(1) / "project.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    del data["segmentation_mode"]  # a project made before the mode existed
    path.write_text(json.dumps(data), encoding="utf-8")
    assert client.get("/api/projects/1").json()["segmentation_mode"] == "instance"
    assert client.patch("/api/projects/1", json={"name": "Q"}).json()["segmentation_mode"] == "instance"


def test_changing_to_semantic_is_refused_while_instance_models_exist(tmp_path):
    client, state, _ = _segmentation_project(tmp_path)
    _instance_model(state)
    refused = client.patch("/api/projects/1", json={"segmentation_mode": "semantic"})
    assert refused.status_code == 409
    assert refused.json()["code"] == "segmentation_mode_has_instance_models"
    assert refused.json()["params"] == {"count": 1, "models": [1]}
    assert client.get("/api/projects/1").json()["segmentation_mode"] == "instance"
    assert client.patch("/api/projects/1", json={"segmentation_mode": "instance"}).status_code == 200


def test_changing_to_semantic_is_allowed_without_instance_models_and_back_warns(tmp_path):
    client, state, _ = _segmentation_project(tmp_path)
    models = ModelStore(state.store.dir(1))
    models.path(1).mkdir(parents=True)
    write_json(
        models.path(1) / "model.json", {"number": 1, "created": "t", "run": 1, "task_kind": "semantic"}
    )
    to_semantic = client.patch("/api/projects/1", json={"segmentation_mode": "semantic"})
    assert to_semantic.status_code == 200 and to_semantic.json()["segmentation_mode"] == "semantic"
    assert "warnings" not in to_semantic.json()
    back = client.patch("/api/projects/1", json={"segmentation_mode": "instance"})
    assert back.json()["segmentation_mode"] == "instance"
    assert back.json()["warnings"] == [{"code": "segmentation_mode_overlap", "params": {}}]
    assert "warnings" not in client.patch("/api/projects/1", json={"name": "Z"}).json()


def test_leaving_segmentation_drops_the_mode_and_arriving_fills_the_default(tmp_path):
    client, _, _ = _segmentation_project(tmp_path, segmentation_mode="semantic")
    left = client.patch("/api/projects/1", json={"task": "detection", "annotations": "discard"})
    assert left.status_code == 200 and left.json()["segmentation_mode"] is None
    arrived = client.patch("/api/projects/1", json={"task": "segmentation", "annotations": "discard"})
    assert arrived.json()["segmentation_mode"] == "instance"
    both = client.patch("/api/projects/1", json={"task": "detection", "segmentation_mode": "semantic"})
    assert both.status_code == 400 and both.json()["code"] == "segmentation_mode_wrong_task"


def test_creation_needs_point_names_for_keypoints_and_targets_for_regression(tmp_path):
    client, _, _ = _segmentation_project(tmp_path)
    for body, code in (
        ({"name": "K", "task": "keypoints"}, "keypoint_names_required"),
        ({"name": "R", "task": "regression"}, "regression_targets_required"),
    ):
        refused = client.post("/api/projects", json=body)
        assert refused.status_code == 400 and refused.json()["code"] == code
    assert [p["name"] for p in client.get("/api/projects").json()] == ["P"]  # nothing was created
    kept = client.post(
        "/api/projects", json={"name": "K", "task": "keypoints", "keypoint_names": ["nose", "eye"]}
    )
    assert kept.status_code == 200 and kept.json()["keypoint_names"] == ["nose", "eye"]
    targets = client.post("/api/projects", json={"name": "R", "task": "regression", "classes": ["age"]})
    assert targets.status_code == 200


#: What a new project of each task needs besides its name.
NEEDS = {"keypoints": {"keypoint_names": ["nose"]}, "regression": {"classes": ["age"]}}


def test_every_project_and_the_list_of_types_carry_the_capabilities_of_the_task(tmp_path):
    client, _ = make_client(tmp_path)
    listed = client.get("/api/project-types").json()["types"]
    assert [entry["task"] for entry in listed] == [task.value for task in Task]
    for number, task in enumerate(Task, start=1):
        created = client.post(
            "/api/projects", json={"name": f"P{number}", "task": task.value, **NEEDS.get(task, {})}
        )
        expected = task.capabilities.as_dict()
        assert created.json()["capabilities"] == expected
        assert client.get(f"/api/projects/{number}").json()["capabilities"] == expected
        assert listed[number - 1]["capabilities"] == expected


def test_a_regression_project_is_created_with_its_targets(regression):
    client, _ = regression
    body = client.get("/api/projects/1").json()
    assert body["task"] == "regression" and body["classes"] == ["age"]


def test_one_damaged_project_file_does_not_hide_the_others(tmp_path):
    client, state = make_projects(tmp_path)
    (state.store.dir(1) / "project.json").write_text("{cut", encoding="utf-8")
    listed = client.get("/api/projects")
    assert listed.status_code == 200
    by_id = {p["id"]: p for p in listed.json()}
    assert "project.json is damaged" in by_id[1]["damaged"] and by_id[1]["counts"]["images"] == 0
    assert "damaged" not in by_id[2]
    detail = client.get("/api/projects/1")
    assert detail.status_code == 409 and "project.json is damaged" in detail.json()["detail"]


def test_damaged_images_file_flags_only_that_project(tmp_path):
    client, state = make_projects(tmp_path)
    (state.store.dir(2) / "images.json").write_text("[", encoding="utf-8")
    by_id = {p["id"]: p for p in client.get("/api/projects").json()}
    assert "images.json is damaged" in by_id[2]["damaged"] and by_id[2]["name"] == "P1"
    assert "damaged" not in by_id[1]


WRONG_SHAPES = [
    ("tasks.json", "[]", ("", "/images")),  # the summary does not read the tasks
    ("tasks.json", '{"zzz": 1}', ("", "/images")),
    ("tasks.json", '{"next_id": 2, "tasks": [{"name": "no id"}]}', ("", "/images")),
    ("images.json", '{"images": []}', ("", "/images", "/summary")),  # [] is an empty project, not damage
    ("images.json", '[{"name": "no id"}]', ("", "/images", "/summary")),
    ("annotations.json", "[]", ("", "/images", "/summary")),
    ("annotations.json", '{"zzz": 1}', ("", "/images", "/summary")),
    ("annotations.json", '{"task": "detection", "images": {"x": [1]}}', ("", "/images", "/summary")),
]


@pytest.mark.parametrize(("name", "content", "routes"), WRONG_SHAPES)
def test_a_data_file_of_the_wrong_shape_is_damaged_not_empty(tmp_path, name, content, routes):
    client, state = make_client(tmp_path)
    created = client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat"]})
    assert created.status_code == 200
    upload(client, 1, [make_image(tmp_path / "a.png"), make_image(tmp_path / "b.png", seed=1)])
    image, revision = _label_first_image(client)
    (state.store.dir(1) / name).write_text(content, encoding="utf-8")
    for route in routes:
        found = client.get(f"/api/projects/1{route}")
        assert found.status_code == 409, (route, found.text)
        assert found.json()["code"] == "file_damaged" and found.json()["params"] == {"file": name}
    client.post("/api/projects/1/images/exclude", json={"ids": [image]})
    client.put(f"/api/projects/1/images/{image}/labels", json={"labels": [], "revision": revision})
    assert (state.store.dir(1) / name).read_text(encoding="utf-8") == content  # never written over


def _label_first_image(client):
    image = client.get("/api/projects/1/images").json()["items"][0]["id"]
    path = f"/api/projects/1/images/{image}/labels"
    body = {
        "labels": [{"label": "cat", "bbox": [0.5, 0.5, 0.2, 0.2]}],
        "revision": client.get(path).json()["revision"],
    }
    saved = client.put(path, json=body)
    assert saved.status_code == 200, saved.text
    return image, saved.json()["revision"]


def test_creating_a_project_next_to_a_damaged_one_never_reuses_its_id(tmp_path):
    client, state = make_projects(tmp_path)
    (state.store.dir(2) / "project.json").write_text("{cut", encoding="utf-8")
    (state.store.root / "next_id.json").unlink()
    created = client.post("/api/projects", json={"name": "New", "task": "detection"})
    assert created.status_code == 200 and created.json()["id"] == 3


def test_a_damaged_counter_is_not_a_bad_request(tmp_path):
    client, state = make_projects(tmp_path, 1)
    (state.store.root / "next_id.json").write_text("{", encoding="utf-8")
    response = client.post("/api/projects", json={"name": "New", "task": "detection"})
    assert response.status_code == 409 and "next_id.json is damaged" in response.json()["detail"]


def _hold_the_lock(state, holding, release):
    """What ingest does for a whole upload: hold the lock of the tasks until ``release``."""
    with TaskStore(state.store.dir(1)).locked():
        holding.set()
        release.wait(10)


def _read_lists(client, results):
    """Read the lists of projects and tasks, keeping the status of each."""
    for url in ("/api/projects", "/api/projects/1", "/api/projects/1/tasks"):
        results[url] = client.get(url).status_code


def test_reading_projects_and_tasks_does_not_wait_for_a_running_upload(tmp_path):
    client, state = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)
    assert upload(client, 1, [path]).status_code == 200
    holding, release = threading.Event(), threading.Event()

    holder = threading.Thread(target=_hold_the_lock, args=(state, holding, release))
    holder.start()
    assert holding.wait(5)
    results: dict = {}
    reader = threading.Thread(target=_read_lists, args=(client, results))
    reader.start()
    reader.join(5)
    still_waiting = reader.is_alive()
    release.set()
    holder.join()
    reader.join()
    assert not still_waiting and set(results.values()) == {200}


def test_class_names_are_limited(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    long_name = client.patch("/api/projects/1", json={"classes": ["x" * 101]})
    assert long_name.status_code == 400 and long_name.json()["code"] == "class_name_too_long"
    assert long_name.json()["params"]["max"] == 100
    many = client.patch("/api/projects/1", json={"classes": [f"c{i}" for i in range(1001)]})
    assert many.status_code == 400 and many.json()["code"] == "too_many_classes"
    assert (
        client.patch("/api/projects/1", json={"classes": ["x" * 100, "b\x00"]}).json()["code"]
        == "class_name_invalid"
    )
    ok = client.patch("/api/projects/1", json={"classes": ["x" * 100, *[f"c{i}" for i in range(999)]]})
    assert ok.status_code == 200
    created = client.post("/api/projects", json={"name": "N", "task": "detection", "classes": ["y" * 101]})
    assert created.status_code == 400 and created.json()["code"] == "class_name_too_long"


def test_a_regression_project_errors_about_names_say_target(tmp_path):
    """A regression project's errors about names have target codes; background is a fine target."""
    client, _ = make_projects(tmp_path, 1)
    made = {"name": "R", "task": "regression"}
    comma = client.post("/api/projects", json={**made, "classes": ["a,b"]})
    assert comma.status_code == 400 and comma.json()["code"] == "target_name_has_comma"
    assert "target" in comma.json()["detail"] and "class" not in comma.json()["detail"]
    long_name = client.post("/api/projects", json={**made, "classes": ["x" * 101]})
    assert long_name.json()["code"] == "target_name_too_long"
    invalid = client.post("/api/projects", json={**made, "classes": ["b\x00"]})
    assert invalid.json()["code"] == "target_name_invalid"
    many = client.post("/api/projects", json={**made, "classes": [f"t{i}" for i in range(1001)]})
    assert many.json()["code"] == "too_many_targets"
    ok = client.post("/api/projects", json={**made, "classes": ["background", "age"]})
    assert ok.status_code == 200
    project_id = ok.json()["id"]
    assert (
        client.patch(f"/api/projects/{project_id}", json={"classes": ["a,b"]}).json()["code"]
        == "target_name_has_comma"
    )
    rename = f"/api/projects/{project_id}/classes/rename"
    assert client.post(rename, json={"old": "age", "new": "BACKGROUND"}).json()["code"] == "target_exists"
    assert client.post(rename, json={"old": "size", "new": "x"}).json()["code"] == "target_not_found"
    assert client.post(rename, json={"old": "age", "new": " "}).json()["code"] == "target_name_empty"


def test_class_names_with_a_comma_or_the_background_name_are_refused(tmp_path):
    client, state = make_projects(tmp_path, 1)
    comma = client.post("/api/projects", json={"name": "N", "task": "detection", "classes": ["a,b"]})
    assert comma.status_code == 400 and comma.json()["code"] == "class_name_has_comma"
    for name in ("background", "__Background__"):
        reserved = client.patch("/api/projects/1", json={"classes": ["cat", name]})
        assert reserved.status_code == 400 and reserved.json()["code"] == "class_name_reserved"
    assert client.patch("/api/projects/1", json={"classes": ["cat", "dog"]}).status_code == 200
    # a project that already has the name keeps it (made before the rule)
    state.store.update(1, classes=["Background", "cat"])
    kept = client.patch("/api/projects/1", json={"classes": ["Background", "cat", "dog"]})
    assert kept.status_code == 200 and kept.json()["classes"] == ["Background", "cat", "dog"]


def _project(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat", "dog"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    ids = [r.id for r in state.manifest(1).all()]
    images = {ids[0]: [Label("cat"), Label("dog")], ids[1]: [Label("cat")]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], images, {}))
    return client, state, ids


def test_colours_are_validated_and_follow_the_classes(tmp_path):
    client, _, _ = _project(tmp_path)
    ok = client.patch(
        "/api/projects/1", json={"class_colors": {"cat": "cat-5", "dog": "#AABBCC", "gone": "cat-1"}}
    )
    assert ok.status_code == 200 and ok.json()["class_colors"] == {"cat": "cat-5", "dog": "#aabbcc"}
    bad = client.patch("/api/projects/1", json={"class_colors": {"cat": "red"}})
    assert bad.status_code == 400 and bad.json()["code"] == "class_color_invalid"
    reordered = client.patch("/api/projects/1", json={"classes": ["dog", "cat"]})
    assert list(reordered.json()["class_colors"]) == ["dog", "cat"]  # the colors stay with their class
    removed = client.patch(
        "/api/projects/1", json={"classes": ["dog"], "classes_action": "remove_annotations"}
    )
    assert removed.json()["class_colors"] == {"dog": "#aabbcc"}


def test_rename_changes_labels_colour_and_list_with_a_backup(tmp_path):
    client, state, ids = _project(tmp_path)
    client.patch("/api/projects/1", json={"class_colors": {"cat": "cat-3"}})
    response = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "kitten"})
    assert response.status_code == 200, response.text
    assert response.json()["classes"] == ["kitten", "dog"] and response.json()["class_colors"] == {
        "kitten": "cat-3"
    }
    found = load_annotations(state.store.dir(1))
    assert found.classes == ["kitten", "dog"]
    assert [lb.label for lb in found.images[ids[0]]] == ["kitten", "dog"] and found.images[ids[1]][
        0
    ].label == "kitten"
    assert list(state.store.dir(1).glob("annotations.*.bak.json"))


def test_rename_refuses_a_taken_unknown_or_empty_name(tmp_path):
    client, _, _ = _project(tmp_path)
    taken = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "DOG"})
    assert taken.status_code == 409 and taken.json()["code"] == "class_exists"
    unknown = client.post("/api/projects/1/classes/rename", json={"old": "bird", "new": "owl"})
    assert unknown.status_code == 404 and unknown.json()["code"] == "class_not_found"
    empty = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "  "})
    assert empty.status_code == 400 and empty.json()["code"] == "class_name_empty"
    case = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "Cat"})
    assert case.status_code == 200 and case.json()["classes"] == ["Cat", "dog"]


def _paused_rename(renaming, go_on, real, *args):
    PausesHere(renaming, go_on)()
    real(*args)


def test_two_renames_at_once_cannot_give_two_classes_one_name(tmp_path, monkeypatch):
    """Both renames found the name free before either renamed: cat and dog became one class silently."""
    client, _, _ = _project(tmp_path)
    renaming, go_on, errors, answers = threading.Event(), threading.Event(), [], []
    real = projects_api.rename_project_classes
    monkeypatch.setattr(
        projects_api, "rename_project_classes", partial(_paused_rename, renaming, go_on, real)
    )
    first = start(
        lambda: client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "owl"}), errors
    )
    assert renaming.wait(5)
    monkeypatch.setattr(projects_api, "rename_project_classes", real)
    rename_dog = {"old": "dog", "new": "owl"}
    second = start_blocked(
        lambda: answers.append(client.post("/api/projects/1/classes/rename", json=rename_dog)), errors
    )
    go_on.set()
    first.join(5)
    second.join(5)
    assert not errors and answers[0].status_code == 409 and answers[0].json()["code"] == "class_exists"
    assert client.get("/api/projects/1").json()["classes"] == ["owl", "dog"]


def test_the_summary_counts_the_images_of_each_class(tmp_path):
    client, _, _ = _project(tmp_path)
    summary = client.get("/api/projects/1/annotations").json()
    assert summary["images_per_class"] == {"cat": 2, "dog": 1} and summary["labels_per_class"] == {
        "cat": 2,
        "dog": 1,
    }


def test_merge_moves_labels_dedupes_image_classes_and_removes_the_source(tmp_path):
    client, state, ids = _project(tmp_path)
    client.patch("/api/projects/1", json={"class_colors": {"cat": "cat-3", "dog": "cat-4"}})
    response = client.post("/api/projects/1/classes/merge", json={"source": "dog", "target": "cat"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["classes"] == ["cat"] and body["class_colors"] == {"cat": "cat-3"}
    assert body["merge"]["moved"] == 1 and body["merge"]["duplicates"] == 1 and body["merge"]["backup"]
    found = load_annotations(state.store.dir(1))
    assert found.classes == ["cat"]
    assert [lb.label for lb in found.images[ids[0]]] == ["cat"] and [
        lb.label for lb in found.images[ids[1]]
    ] == ["cat"]
    assert list(state.store.dir(1).glob("annotations.*.bak.json"))


def test_merge_keeps_every_object_and_refuses_bad_requests(tmp_path):
    client, state, ids = _project(tmp_path)
    boxes = {ids[0]: [Label("cat", bbox=[0, 0, 0.5, 0.5]), Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat", "dog"], boxes, {}))
    assert (
        client.post("/api/projects/1/classes/merge", json={"source": "dog", "target": "cat"}).status_code
        == 200
    )
    kept = load_annotations(state.store.dir(1)).images[ids[0]]
    assert [lb.label for lb in kept] == ["cat", "cat"]  # two boxes stay two boxes
    same = client.post("/api/projects/1/classes/merge", json={"source": "cat", "target": "cat"})
    assert same.status_code == 400 and same.json()["code"] == "class_merge_same"
    unknown = client.post("/api/projects/1/classes/merge", json={"source": "bird", "target": "cat"})
    assert unknown.status_code == 404 and unknown.json()["code"] == "class_not_found"


DELETES = (
    "/api/projects/1/datasets/9",
    "/api/projects/1/models/9",
    "/api/projects/1/runs/9",
    "/api/projects/1/tasks/9",
    "/api/projects/999",
    "/api/trash/zz",
)


@pytest.mark.parametrize("path", DELETES)
def test_deleting_something_that_does_not_exist_is_a_404_with_or_without_a_body(tmp_path, path):
    """#3864: the 404 comes before the confirmation on every delete, whatever the body."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection", "classes": ["a"]})
    confirmed = {"confirm_name": "Cats"} if path == "/api/projects/999" else {"confirm": True}
    for body in (None, {}, confirmed):
        answer = client.request("DELETE", path, json=body)
        assert answer.status_code == 404, (path, body, answer.text)


@pytest.mark.parametrize(
    "path",
    [
        "/api/projects/1/datasets/1",
        "/api/projects/1/models/1",
        "/api/projects/1/runs/1",
        "/api/projects/1/tasks/1",
        "/api/projects/1",
        "/api/trash",
        "/api/training/weights-cache",
    ],
)
def test_deleting_without_the_confirmation_is_a_400_confirm_required_on_every_route(tmp_path, path):
    """#3864: a missing or empty body is ``confirm_required`` on every delete, never a 422."""
    client, state = training_project(tmp_path)
    client.app.include_router(weights_cache_api.router)
    client.post("/api/projects/1/runs", json={"dataset": 1, "model": "fasterrcnn_resnet50_fpn"})
    card = ModelStore(state.store.dir(1)).path(1)
    card.mkdir(parents=True)
    write_json(card / "model.json", {"number": 1, "model": "yolov8n", "task_kind": "detection"})
    for body in (None, {}):
        answer = client.request("DELETE", path, json=body)
        assert (answer.status_code, answer.json()["code"]) == (400, "confirm_required"), (path, body)
    assert (
        client.request("DELETE", "/api/projects/1", json={"confirm_name": "Q"}).json()["code"]
        == "name_mismatch"
    )


def test_a_copy_of_the_trash_needs_the_confirmation_too(tmp_path):
    """#3864: ``DELETE /trash/{id}`` of a real copy is ``confirm_required`` without a body."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection", "classes": ["a"]})
    copy = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).json()["trash"]
    for body in (None, {}):
        answer = client.request("DELETE", f"/api/trash/{copy}", json=body)
        assert (answer.status_code, answer.json()["code"]) == (400, "confirm_required")


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422
