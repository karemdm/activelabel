import pytest
from api_client import cancel_by_job
from training_fakes import saved_model_project, wait_for

from activelabel.core import optional
from activelabel.curation.evaluation import fiftyone as evaluation_fiftyone
from activelabel.curation.evaluation import job as evaluation_job
from activelabel.datasets.store import DatasetStore
from activelabel.labels.model import load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.runs.store import RunStore
from activelabel.web.api.model import evaluation as evaluation_api

URL = "/api/projects/1/models/1/evaluation"
FINISHED = ("done", "failed", "cancelled")
RESULT = {
    "kind": "classification",
    "images": 2,
    "metrics": {"accuracy": 0.5, "macro_f1": 0.4},
    "classes": [],
    "confusion": {"classes": [], "other": False, "missing": False, "matrix": []},
    "worst": ["x"],
    "fields": [],
}


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A project with 8 labeled images and a saved model m1 (fake workers; FiftyOne replaced)."""
    test_client, state, runner = saved_model_project(tmp_path)
    monkeypatch.setattr(evaluation_job.evaluation_fiftyone, "evaluate", lambda *args: dict(RESULT))
    monkeypatch.setattr(evaluation_job.push, "sync_dataset", lambda *args: "dataset")
    monkeypatch.setattr(evaluation_job.fiftyone_runs, "record", lambda *args, **kwargs: "key")
    yield test_client, state
    runner.shutdown()


def finished(test_client):
    return lambda: (s := test_client.get(URL).json()).get("status") in FINISHED and s


def code(response, status):
    assert response.status_code == status, response.text
    return response.json()["code"]


def test_nothing_evaluated_yet(client):
    test_client, _ = client
    assert test_client.get(URL).json() == {"active": None, "left": 0}
    assert code(test_client.get("/api/projects/1/models/9/evaluation"), 404) == "model_not_found"
    assert test_client.get("/api/projects/9/models/1/evaluation").status_code == 404
    assert test_client.post("/api/projects/9/models/1/evaluation").status_code == 404
    assert code(test_client.post("/api/projects/1/models/9/evaluation"), 404) == "model_not_found"


def test_the_evaluation_runs_and_its_result_is_shown(client):
    test_client, _ = client
    queued = test_client.post(URL, json={"device": "cpu"}).json()
    assert queued["status"] == "queued" and queued["device"] == "cpu"
    assert (queued["version"], queued["part"], queued["images"]) == (1, "test", 2)
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["result"]["worst"] == ["x"] and done["result"]["part"] == "test"
    assert test_client.get("/api/projects/1/models/2/evaluation").status_code == 404


def test_the_body_is_optional_and_can_choose_the_part(client):
    test_client, _ = client
    chosen = test_client.post(URL, json={"part": "val", "version": 1, "tta": True}).json()
    assert chosen["part"] == "val" and chosen["tta"] is True
    assert wait_for(finished(test_client))["status"] == "done"
    defaults = test_client.post(URL).json()  # no body: the defaults
    assert defaults["part"] == "test" and defaults["tta"] is False
    assert wait_for(lambda: (s := test_client.get(URL).json())["status"] == "done" and s["part"] == "test")


def test_a_part_or_version_that_does_not_fit_is_refused(client):
    test_client, _ = client
    assert code(test_client.post(URL, json={"part": "all"}), 400) == "part_unknown"
    assert code(test_client.post(URL, json={"fold": 1}), 400) == "version_has_no_folds"
    assert code(test_client.post(URL, json={"version": 7}), 404) == "dataset_not_found"
    assert test_client.get(URL).json() == {"active": None, "left": 0}


def test_a_model_whose_version_is_gone_is_marked_and_never_moves_to_another_version(client):
    test_client, state = client
    project_dir = state.store.dir(1)
    assert test_client.post("/api/projects/1/datasets", json={}).status_code == 200
    deleted = test_client.request(
        "DELETE", "/api/projects/1/datasets/1", json={"confirm": True, "confirm_runs": True}
    )
    assert deleted.json() == {"deleted": True} and not DatasetStore(project_dir).exists(1)
    (card,) = [m for m in test_client.get("/api/projects/1/models").json()["models"] if m["number"] == 1]
    assert card["dataset"] == 1 and card["dataset_deleted"] is True
    assert card["dataset_kept"]["version"] == 1 and card["dataset_kept"]["sizes"]["test"] == 2
    assert test_client.post(URL).json()["version"] == 1  # its own kept parts, not the newest version
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["result"]["version_deleted"] is True
    (project_dir / "datasets" / "deleted" / "v1.json").unlink()  # deleted before the parts were kept
    (card,) = [m for m in test_client.get("/api/projects/1/models").json()["models"] if m["number"] == 1]
    assert card["dataset_deleted"] is True and card["dataset_kept"] is None
    answer = test_client.post(URL)
    assert code(answer, 409) == "evaluation_version_deleted" and answer.json()["params"] == {"version": 1}


def test_a_model_says_when_the_run_it_was_saved_from_is_gone(client):
    """#1826: the delete question of a model must not send the person to a run that no longer exists."""
    test_client, state = client
    (card,) = [m for m in test_client.get("/api/projects/1/models").json()["models"] if m["number"] == 1]
    assert card["run_deleted"] is False
    runs = RunStore(state.store.dir(1))
    runs.delete(card["run"])
    (card,) = [m for m in test_client.get("/api/projects/1/models").json()["models"] if m["number"] == 1]
    assert card["run_deleted"] is True


def test_a_device_this_computer_does_not_have_is_refused(client):
    test_client, _ = client
    assert test_client.post(URL, json={"device": "tpu"}).status_code == 400
    assert test_client.get(URL).json() == {"active": None, "left": 0}


def test_without_fiftyone_the_evaluation_is_not_offered(client, monkeypatch):
    test_client, _ = client
    monkeypatch.setattr(optional, "FIFTYONE", False)
    assert code(test_client.post(URL, json={}), 501) == "fiftyone_not_installed"


def test_a_project_that_fiftyone_cannot_evaluate_here_is_refused(client, monkeypatch):
    test_client, state = client
    state.store.update(1, task="keypoints")
    # every project type is evaluated now (keypoints by OKS): one taken out of the list stands for a new type
    monkeypatch.setattr(evaluation_fiftyone, "TASKS", (Task.CLASSIFICATION,))
    response = test_client.post(URL, json={})
    assert code(response, 400) == "evaluation_task_unsupported" and response.json()["params"] == {
        "task": "keypoints"
    }


def test_a_model_that_does_not_fit_the_project_is_a_400(client):
    test_client, state = client
    state.store.update(1, task="detection")
    response = test_client.post(URL, json={})
    assert code(response, 400) == "preannotation_kind_mismatch"
    assert "the project is now" in response.json()["detail"]


def test_a_part_without_reviewed_images_is_a_conflict(client):
    test_client, state = client
    annotations = load_annotations(state.store.dir(1))
    annotations.images.clear()
    save_annotations(state.store.dir(1), annotations)
    response = test_client.post(URL, json={})
    assert code(response, 409) == "no_images_in_part" and response.json()["params"] == {
        "version": 1,
        "part": "test",
    }


def test_one_evaluation_at_a_time_and_cancel(client):
    test_client, state = client
    gate: list[bool] = []  # keeps the lane busy: the evaluation waits in the queue
    state.runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    assert test_client.post(URL, json={}).json()["status"] == "queued"
    again = test_client.post(URL, json={})
    assert code(again, 409) == "evaluation_running" and again.json()["params"] == {"model": 1}
    assert cancel_by_job(test_client, URL)["status"] == "cancelled"
    gate.append(True)
    assert test_client.get(URL).json()["status"] == "cancelled"
    assert test_client.post(URL, json={}).status_code == 200  # a new one may start
    assert wait_for(finished(test_client))["status"] == "done"


def test_the_note_of_a_worst_image_is_read_on_its_own(client):
    """#2545: the boxes right and wrong of one image; an image that is not among the worst ones is 404."""
    test_client, state = client
    note = {"fp": 1, "fn": 0, "boxes": [{"status": "fp", "label": "cat", "score": 0.8, "bbox": [0, 0, 1, 1]}]}
    result = {**RESULT, "kind": "detection", "version": 1, "worst": ["x"], "worst_notes": {"x": note}}
    evaluation_job._patch(state.store.dir(1), 1, status="done", result=result)
    assert test_client.get(f"{URL}/images/x").json() == {"kind": "detection", "note": note}
    assert code(test_client.get(f"{URL}/images/y"), 404) == "evaluation_image_not_found"
    assert code(test_client.get("/api/projects/1/models/9/evaluation/images/x"), 404) == "model_not_found"


def test_the_result_on_the_test_part_carries_the_leak_alert_of_its_version(client, monkeypatch):
    """#2818: the ``test_leaks`` alert of the runs is also on the evaluation of a leaky test part."""
    test_client, state = client
    alert = {"code": "test_leaks", "params": {"pairs": 3, "version": 1}}
    leaks = {1: [alert]}
    monkeypatch.setattr(evaluation_api, "leak_alerts", lambda project_dir, version: leaks.get(version, []))
    for part, expected in (("test", [alert]), ("val", None)):
        result = {**RESULT, "version": 1, "part": part}
        evaluation_job._patch(state.store.dir(1), 1, status="done", result=result)
        assert test_client.get(URL).json()["result"].get("alerts") == expected
    result = {**RESULT, "version": 2, "part": "test"}  # a version without near duplicates
    evaluation_job._patch(state.store.dir(1), 1, status="done", result=result)
    assert "alerts" not in test_client.get(URL).json()["result"]


def test_a_stopped_evaluation_can_go_on_and_one_cut_by_a_restart_is_queued_again(client):
    """#3437: Retomar queues a stopped evaluation with its part and settings; a restart does it by itself."""
    test_client, state = client
    assert code(test_client.post(URL + "/resume"), 409) == "evaluation_not_resumable"
    assert code(test_client.post("/api/projects/1/models/9/evaluation/resume"), 404) == "model_not_found"
    test_client.post(URL, json={"device": "cpu", "part": "val"})
    wait_for(finished(test_client))
    evaluation_job._patch(state.store.dir(1), 1, status="running", job="gone")
    resumed = test_client.post(URL + "/resume").json()
    assert resumed["status"] in ("queued", "running")
    assert (resumed["part"], resumed["device"]) == ("val", "cpu")
    assert wait_for(finished(test_client))["status"] == "done"
    evaluation_job._patch(state.store.dir(1), 1, status="running", job="gone")
    evaluation_api.restore_evaluation(state, {"project_id": 1, "params": {"model": 1}})
    assert wait_for(finished(test_client))["status"] == "done"
    evaluation_api.restore_evaluation(state, {"project_id": 1, "params": {"model": 1}})  # done: only logged
    evaluation_api.restore_evaluation(state, {"project_id": 9, "params": {"model": 1}})


def test_4204_a_model_is_evaluated_on_a_task_alone(client):
    test_client, _ = client
    assert code(test_client.post(URL, json={"task": 1, "part": "test"}), 400) == "evaluation_task_and_part"
    assert code(test_client.post(URL, json={"task": 1, "version": 1}), 400) == "evaluation_task_and_part"
    assert code(test_client.post(URL, json={"task": 9}), 404) == "task_not_found"
    queued = test_client.post(URL, json={"task": 1}).json()
    assert (queued["part"], queued["task"], queued["version"], queued["images"]) == ("task", 1, None, 2)
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["result"]["task_name"] == queued["task_name"]
    assert "version_deleted" not in done["result"] and "leak_alerts" not in done["result"]
