"""Tests of the projects endpoints (``activelabel.web.api.workspace.projects``)."""

import json
import tempfile
import threading
import time
from pathlib import Path

from api_client import make_client, upload
from races import start, start_blocked
from sample_images import make_image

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
from activelabel.web.api.workspace import projects as projects_api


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
    assert client.post("/api/projects", json={"name": "cats", "task": "detection"}).status_code == 400
    assert client.post("/api/projects", json={"name": "X", "task": "nope"}).status_code == 422
    changed = client.patch("/api/projects/1", json={"description": "d", "task": "segmentation"}).json()
    assert changed["task"] == "segmentation" and changed["description"] == "d"
    assert client.get("/api/projects/99").status_code == 404
    wrong = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Dogs"})
    assert wrong.status_code == 400
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).json() == {"deleted": 1}
    assert client.get("/api/projects").json() == []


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


def _finished_jobs(state, project_id):
    jobs = state.jobs.list(project_id)
    for job in jobs:
        for _ in range(500):
            if job.status in ("done", "failed", "cancelled"):
                break
            time.sleep(0.01)
    return jobs


def test_deleting_a_project_drops_its_fiftyone_dataset_in_a_queued_job(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    record_name(state.store.dir(1), "activelabel-1-abc12345")
    dropped = []
    monkeypatch.setattr(projects_api, "FIFTYONE", True)
    monkeypatch.setattr(
        projects_api.bridge_datasets, "delete_dataset", lambda *args: dropped.append(args) or True
    )
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).status_code == 200
    [job] = _finished_jobs(state, 1)
    assert (job.kind, job.status, job.result) == (
        projects_api.DROP_DATASET,
        "done",
        {"dataset_deleted": True},
    )
    assert dropped == [(state.store.dir(1), 1, "activelabel-1-abc12345")]


def test_deleting_a_project_touches_fiftyone_only_when_it_has_a_dataset(tmp_path, monkeypatch):
    dropped = []
    monkeypatch.setattr(projects_api, "FIFTYONE", True)
    monkeypatch.setattr(projects_api.bridge_datasets, "delete_dataset", lambda *args: dropped.append(args[2]))
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Never", "task": "detection"})
    client.post("/api/projects", json={"name": "Used", "task": "detection"})
    record_name(state.store.dir(2), "activelabel-2-abcd1234")
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Never"}).status_code == 200
    assert state.jobs.list(1) == []  # no FiftyOne for a project that never used it
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "Used"}).status_code == 200
    _finished_jobs(state, 2)
    assert dropped == ["activelabel-2-abcd1234"]


def test_deleting_a_project_without_fiftyone_does_not_start_its_database(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    record_name(state.store.dir(1), "activelabel-1-abc12345")
    dropped = []
    monkeypatch.setattr(projects_api, "FIFTYONE", False)
    monkeypatch.setattr(projects_api.bridge_datasets, "delete_dataset", lambda *args: dropped.append(args))
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).status_code == 200
    assert dropped == [] and state.jobs.list(1) == []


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
    monkeypatch.setattr(projects_api, "recorded_name", lambda folder: state.store.delete(1) or "")
    answer = client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"})
    assert answer.status_code == 404 and answer.json()["code"] == "project_not_found"


def test_a_job_queued_while_a_project_is_being_deleted_waits_for_the_delete(tmp_path, monkeypatch):
    """#1585: the delete checks that the project is idle and deletes it as one step."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    deleting, go_on, errors = threading.Event(), threading.Event(), []

    def recorded_name_waits(folder):  # the delete stops after its check, before it deletes
        deleting.set()
        go_on.wait(5)
        return ""

    monkeypatch.setattr(projects_api, "recorded_name", recorded_name_waits)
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
