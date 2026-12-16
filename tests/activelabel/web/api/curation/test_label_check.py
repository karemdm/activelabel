import json

import pytest
from label_estimate_cases import estimate_project
from training_fakes import save_fold_model, saved_model_project, wait_for

from activelabel.core import optional
from activelabel.curation.similarity.index import SimilarityStore
from activelabel.labels.model import load_annotations, save_annotations

URL = "/api/projects/1/curation/mistakenness"
FINISHED = ("done", "failed", "cancelled")


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A project with 8 labelled images and a saved model m1 (fake workers; FiftyOne off)."""
    test_client, state, runner = saved_model_project(tmp_path)
    monkeypatch.setattr(optional, "FIFTYONE", False)  # the check does not need it
    yield test_client, state
    runner.shutdown()


def finished(test_client):
    return lambda: (s := test_client.get(URL).json()).get("status") in FINISHED and s


def code(response, status):
    assert response.status_code == status, response.text
    return response.json()["code"]


def test_nothing_checked_yet(client):
    test_client, _ = client
    assert test_client.get(URL).json() == {}
    assert test_client.get("/api/projects/9/curation/mistakenness").status_code == 404
    assert test_client.post("/api/projects/9/curation/mistakenness", json={"model": 1}).status_code == 404
    assert test_client.post("/api/projects/9/curation/mistakenness/cancel").status_code == 404


def test_the_check_runs_and_its_scores_are_shown(client):
    test_client, _ = client
    queued = test_client.post(URL, json={"model": 1, "device": "cpu"}).json()
    assert queued["status"] == "queued" and queued["device"] == "cpu" and queued["model"] == 1
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and len(done["scores"]) == 8 and done["checked"] == 8


def test_without_a_model_in_the_body_the_trained_model_is_used(client):
    test_client, _ = client
    queued = test_client.post(URL, json={}).json()
    assert queued["source"] == "model" and queued["model"] == 1
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["source"] == "model"


@pytest.fixture
def no_model(tmp_path, monkeypatch):
    """A classification project with embeddings and no saved model (FiftyOne off)."""
    test_client, state, runner, ids = estimate_project(tmp_path)
    monkeypatch.setattr(optional, "FIFTYONE", False)
    yield test_client, state, ids
    runner.shutdown()


def test_without_a_trained_model_the_check_is_an_estimate(no_model):
    test_client, _, ids = no_model
    queued = test_client.post(URL, json={"device": "cpu"}).json()
    assert queued["status"] == "queued" and queued["source"] == "estimate" and queued["model"] is None
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["source"] == "estimate" and len(done["scores"]) == 8
    assert done["scores"][ids[0]]["issue"] is True and done["scores"][ids[0]]["suggested"] == "a"


def test_the_estimate_says_why_it_cannot_run(no_model):
    test_client, state, ids = no_model
    project_dir = state.store.dir(1)
    annotations = load_annotations(project_dir)
    for image_id in ids[2:]:
        del annotations.images[image_id]
    save_annotations(project_dir, annotations)
    response = test_client.post(URL, json={})
    assert code(response, 409) == "label_estimate_not_enough"
    assert response.json()["params"] == {"classes": 2, "groups": 3}


def test_a_device_this_computer_does_not_have_is_refused(client):
    test_client, _ = client
    response = test_client.post(URL, json={"model": 1, "device": "tpu"})
    assert response.status_code == 400, response.text
    assert test_client.get(URL).json() == {}


def test_the_check_does_not_need_fiftyone(client):
    test_client, _ = client
    assert test_client.post(URL, json={"model": 1}).status_code == 200
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and done["fiftyone_error"] == ""


def test_a_model_that_does_not_exist_is_a_404(client):
    test_client, _ = client
    assert code(test_client.post(URL, json={"model": 9}), 404) == "model_not_found"


def test_a_model_that_does_not_fit_the_project_is_a_400(client):
    test_client, state = client
    state.store.update(1, task="detection")
    response = test_client.post(URL, json={"model": 1})
    assert code(response, 400) == "mistakenness_model_unusable"
    assert "the project is now" in response.json()["detail"]


def test_without_labelled_images_it_is_a_conflict(client):
    test_client, state = client
    annotations = load_annotations(state.store.dir(1))
    annotations.images.clear()
    save_annotations(state.store.dir(1), annotations)
    assert code(test_client.post(URL, json={"model": 1}), 409) == "no_labelled_images"


def test_one_check_at_a_time_and_cancel(client):
    test_client, state = client
    gate: list[bool] = []  # keeps the lane busy: the check waits in the queue
    state.runner.enqueue_tool(1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30))
    assert test_client.post(URL, json={"model": 1}).json()["status"] == "queued"
    assert code(test_client.post(URL, json={"model": 1}), 409) == "mistakenness_running"
    cancelled = test_client.post(f"{URL}/cancel")
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
    gate.append(True)
    assert test_client.get(URL).json()["status"] == "cancelled"
    assert test_client.post(URL, json={"model": 1}).status_code == 200  # a new one may start
    assert wait_for(finished(test_client))["status"] == "done"


def test_the_out_of_fold_mode_is_offered_when_every_fold_has_a_model(client):
    test_client, state = client
    offer = f"{URL}/out-of-fold"
    assert test_client.get(offer, params={"model": 1}).json() == {
        "available": False,
        "folds": 0,
        "models": {},
    }
    assert test_client.get(offer, params={"model": 9}).status_code == 404
    assert (
        test_client.get("/api/projects/9/curation/mistakenness/out-of-fold", params={"model": 1}).status_code
        == 404
    )
    assert (
        code(test_client.post(URL, json={"model": 1, "out_of_fold": True}), 409) == "out_of_fold_unavailable"
    )
    created = test_client.post(
        "/api/projects/1/datasets", json={"kfold": 2, "split": {"train": 0, "val": 0, "test": 0}}
    )
    assert created.status_code == 200
    models = [save_fold_model(test_client, state, state.runner, 2, fold) for fold in (0, 1)]
    assert test_client.get(offer, params={"model": models[0]}).json() == {
        "available": True,
        "folds": 2,
        "models": {"0": models[0], "1": models[1]},
    }
    assert test_client.post(URL, json={"model": models[0], "out_of_fold": True}).json()["out_of_fold"] is True
    assert wait_for(finished(test_client))["status"] == "done"


def test_a_check_limited_to_a_cluster_of_the_map_says_so(no_model):
    test_client, state, ids = no_model
    points = {"ids": ids, "xy": [[0.0, 0.0]] * 8, "group": [0] * 3 + [1] * 5}
    saved = {"status": "done", "groups": [], "points_version": "v1", "points": points}
    SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    queued = test_client.post(URL, json={"group": 0, "scope_name": "Cluster 1"}).json()
    assert queued["scope"] == {"group": 0, "drawn": "", "name": "Cluster 1", "ids": ids[:3]}
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and sorted(done["scores"]) == sorted(ids[:3]) and done["checked"] == 3
    assert done["scores"][ids[0]]["issue"] is True  # still compared with every labelled image
    assert code(test_client.post(URL, json={"drawn": "nope"}), 409) == "scope_empty"
    assert test_client.post(URL, json={}).json()["scope"] is None
