import json

import pytest
from api_client import cancel_by_job, make_client
from label_estimate_cases import estimate_project
from training_fakes import save_fold_model, saved_model_project, wait_for

from activelabel.core import optional
from activelabel.core.storage import write_json
from activelabel.curation.label_check import job as label_job
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels.model import load_annotations, save_annotations
from activelabel.web.core.api_common import OFFSET_MAX

URL = "/api/projects/1/curation/mistakenness"
FINISHED = ("done", "failed", "cancelled")


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A project with 8 labeled images and a saved model m1 (fake workers; FiftyOne off)."""
    test_client, state, runner = saved_model_project(tmp_path)
    monkeypatch.setattr(optional, "FIFTYONE", False)  # the check does not need it
    yield test_client, state
    runner.shutdown()


def finished(test_client):
    return lambda: (s := test_client.get(URL).json()).get("status") in FINISHED and s


def scores(state):
    """The rows of the last check of project 1, as saved (the state the interface polls leaves them out)."""
    return json.loads(label_job.store(state.store.dir(1)).path.read_text())["scores"]


def code(response, status):
    assert response.status_code == status, response.text
    return response.json()["code"]


def test_nothing_checked_yet(client):
    test_client, _ = client
    assert test_client.get(URL).json() == {}
    assert test_client.get("/api/projects/9/curation/mistakenness").status_code == 404
    assert test_client.post("/api/projects/9/curation/mistakenness", json={"model": 1}).status_code == 404


def test_the_check_runs_and_its_scores_are_shown(client):
    test_client, state = client
    queued = test_client.post(URL, json={"model": 1, "device": "cpu"}).json()
    assert queued["status"] == "queued" and queued["device"] == "cpu" and queued["model"] == 1
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and len(scores(state)) == 8 and done["checked"] == 8
    assert "scores" not in done and done["suspects"] == test_client.get(f"{URL}/suspects").json()["all"]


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
    test_client, state, ids = no_model
    queued = test_client.post(URL, json={"device": "cpu"}).json()
    assert queued["status"] == "queued" and queued["source"] == "estimate" and queued["model"] is None
    done = wait_for(finished(test_client))
    rows = scores(state)
    assert done["status"] == "done" and done["source"] == "estimate" and len(rows) == 8
    assert rows[ids[0]]["issue"] is True and rows[ids[0]]["suggested"] == "a"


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


def test_a_model_that_does_not_fit_the_project_is_a_conflict(client):
    """#2331: a model that cannot predict here is a state of the project, not a malformed request."""
    test_client, state = client
    state.store.update(1, task="detection")
    response = test_client.post(URL, json={"model": 1})
    assert code(response, 400) == "preannotation_kind_mismatch"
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
    assert cancel_by_job(test_client, URL)["status"] == "cancelled"
    gate.append(True)
    assert test_client.get(URL).json()["status"] == "cancelled"
    assert test_client.post(URL, json={"model": 1}).status_code == 200  # a new one may start
    assert wait_for(finished(test_client))["status"] == "done"


def test_the_out_of_fold_mode_is_offered_when_every_fold_has_a_model(client):
    test_client, state = client
    offer = f"{URL}/out-of-fold"
    assert test_client.get(offer, params={"model": 1}).json() == {
        "model": 1,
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
        "model": models[0],
        "available": True,
        "folds": 2,
        "models": {"0": models[0], "1": models[1]},
    }
    assert test_client.post(URL, json={"model": models[0], "out_of_fold": True}).json()["out_of_fold"] is True
    assert wait_for(finished(test_client))["status"] == "done"


def test_the_offer_of_the_automatic_mode_names_the_trained_model(client):
    assert client[0].get(f"{URL}/out-of-fold").json()["model"] == 1


def test_without_a_model_the_offer_of_the_automatic_mode_names_none(no_model):
    assert no_model[0].get(f"{URL}/out-of-fold").json() == {
        "model": None,
        "available": False,
        "folds": 0,
        "models": {},
    }  # the initial estimate


def test_a_check_limited_to_a_cluster_of_the_map_says_so(no_model):
    test_client, state, ids = no_model
    points = {"ids": ids, "xy": [[0.0, 0.0]] * 8, "group": [0] * 3 + [1] * 5}
    saved = {"status": "done", "groups": [], "points_version": "v1", "points": points}
    SimilarityStore(state.store.dir(1)).state_path.write_text(json.dumps(saved))
    queued = test_client.post(URL, json={"group": 0, "scope_name": "Cluster 1"}).json()
    assert queued["scope"] == {"group": 0, "drawn": "", "name": "Cluster 1", "ids": ids[:3]}
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and sorted(scores(state)) == sorted(ids[:3]) and done["checked"] == 3
    assert scores(state)[ids[0]]["issue"] is True  # still compared with every labeled image
    assert done["scope"] == {"group": 0, "drawn": "", "name": "Cluster 1"}  # the poll leaves the ids out
    assert code(test_client.post(URL, json={"drawn": "nope"}), 409) == "scope_empty"
    assert test_client.post(URL, json={}).json()["scope"] is None


def test_a_check_from_a_selection_of_the_map_checks_only_those_images(no_model):
    test_client, state, ids = no_model
    picked = [ids[4], ids[1]]
    queued = test_client.post(URL, json={"ids": picked, "scope_name": "Seleção"}).json()
    assert queued["scope"] == {"group": None, "drawn": "", "name": "Seleção", "ids": [ids[1], ids[4]]}
    done = wait_for(finished(test_client))
    assert done["status"] == "done" and sorted(scores(state)) == sorted(picked) and done["checked"] == 2


def checked(state, rows, **extra):
    """Save a finished check with these rows (image id to row) for project 1."""
    write_json(label_job.store(state.store.dir(1)).path, {"status": "done", "scores": rows, **extra})


def test_the_suspects_are_listed_by_score_with_their_labels_and_filtered_by_class(client):
    """#1742: the check found suspicious labels, but no screen listed them."""
    test_client, state = client
    empty = test_client.get(f"{URL}/suspects").json()
    assert (empty["items"], empty["total"], empty["all"], empty["classes"]) == ([], 0, 0, {})
    ids = state.manifest(1).ids()
    given = {
        i: [lb.label for lb in labels] for i, labels in load_annotations(state.store.dir(1)).images.items()
    }
    other = {i: next(c for c in state.project(1).classes if c not in given[i]) for i in ids}
    checked(
        state,
        {
            ids[0]: {"mistakenness": 0.6, "suggested": other[ids[0]], "issue": True},
            ids[1]: {"mistakenness": 0.9, "suggested": other[ids[1]]},
            ids[2]: {"mistakenness": 0.1},  # not suspicious
        },
    )
    page = test_client.get(f"{URL}/suspects").json()
    assert [r["id"] for r in page["items"]] == [ids[1], ids[0]] and page["total"] == page["all"] == 2
    first = page["items"][0]
    assert (first["labels"], first["suggested"], first["score"]) == (given[ids[1]], other[ids[1]], 0.9)
    assert first["name"] == next(r.name for r in state.manifest(1).active() if r.id == ids[1])
    label = given[ids[0]][0]
    one = test_client.get(f"{URL}/suspects", params={"label": label}).json()
    assert ids[0] in [r["id"] for r in one["items"]] and one["all"] == 2 and page["classes"][label] >= 1
    assert len(test_client.get(f"{URL}/suspects", params={"offset": 1, "limit": 1}).json()["items"]) == 1
    assert test_client.get(f"{URL}/suspects", params={"limit": 500}).status_code == 422
    high = test_client.get(f"{URL}/suspects", params={"min_score": 0.8}).json()  # #2305: from a lowest score
    assert [r["id"] for r in high["items"]] == [ids[1]] and high["min_score"] == 0.8 and high["all"] == 2
    assert test_client.get(f"{URL}/suspects", params={"min_score": 2}).status_code == 422


def test_a_kept_or_accepted_label_leaves_the_list_and_the_count(client):
    test_client, state = client
    ids = state.manifest(1).ids()
    given = {
        i: [lb.label for lb in labels] for i, labels in load_annotations(state.store.dir(1)).images.items()
    }
    other = {i: next(c for c in state.project(1).classes if c not in given[i]) for i in ids}
    checked(state, {i: {"mistakenness": 0.8, "suggested": other[i]} for i in ids[:3]})
    assert test_client.get("/api/projects/1/curation").json()["counts"]["suspicious_annotations"] == 3
    assert test_client.post(f"{URL}/keep", json={"ids": [ids[0]]}).json() == {"kept": 1}
    accepted = test_client.post(
        "/api/projects/1/labels/bulk", json={"ids": [ids[1]], "label": other[ids[1]], "mode": "replace"}
    )
    assert accepted.status_code == 200, accepted.text
    assert [r["id"] for r in test_client.get(f"{URL}/suspects").json()["items"]] == [ids[2]]
    assert test_client.get("/api/projects/1/curation").json()["counts"]["suspicious_annotations"] == 1
    assert test_client.post(f"{URL}/keep", json={"ids": []}).status_code == 422
    assert (
        test_client.post("/api/projects/9/curation/mistakenness/keep", json={"ids": ["x"]}).status_code == 404
    )


def test_a_kept_label_is_listed_apart_and_comes_back_to_the_list_and_the_count(client):
    """The way back from Keep once its toast is gone, and the count of the check follows the list."""
    test_client, state = client
    ids = state.manifest(1).ids()
    checked(state, {i: {"mistakenness": 0.8} for i in ids[:3]}, checked=8)
    assert test_client.get(URL).json()["suspects"] == 3
    assert test_client.post(f"{URL}/keep", json={"ids": [ids[0]]}).json() == {"kept": 1}
    assert test_client.get(URL).json()["suspects"] == 2 == test_client.get(f"{URL}/suspects").json()["all"]
    held = test_client.get(f"{URL}/suspects", params={"kept": True}).json()
    assert [r["id"] for r in held["items"]] == [ids[0]] and held["all"] == held["kept"] == 1
    assert test_client.get(f"{URL}/suspects").json()["kept"] == 1
    assert test_client.post(f"{URL}/keep", json={"ids": [ids[0]], "kept": False}).json() == {"kept": 0}
    assert test_client.get(URL).json()["suspects"] == 3
    assert test_client.get(f"{URL}/suspects", params={"kept": True}).json()["items"] == []


def test_every_suggestion_of_the_list_shown_is_accepted_at_once_and_undone_at_once(client):
    """#2305: 1,524 suspects could only be accepted one by one."""
    test_client, state = client
    ids = state.manifest(1).ids()
    given = {
        i: [lb.label for lb in labels] for i, labels in load_annotations(state.store.dir(1)).images.items()
    }
    other = {i: next(c for c in state.project(1).classes if c not in given[i]) for i in ids}
    rows = {i: {"mistakenness": 0.9, "suggested": other[i], "confidence": 0.8} for i in ids[:2]}
    rows[ids[2]] = {"mistakenness": 0.6, "suggested": other[ids[2]], "confidence": 0.8}  # under the level
    rows[ids[3]] = {"mistakenness": 0.95}  # nothing to accept
    rows[ids[4]] = {
        "mistakenness": 0.9,
        "suggested": other[ids[4]],
        "confidence": 0.4,
    }  # too weak for all at once
    checked(state, rows)
    assert test_client.get(f"{URL}/suspects", params={"min_score": 0.8}).json()["acceptable"] == 2
    done = test_client.post(f"{URL}/accept", json={"min_score": 0.8})
    assert done.status_code == 200, done.text
    assert done.json()["changed"] == 2 and done.json()["undo"]
    now = load_annotations(state.store.dir(1)).images
    assert [now[i][0].label for i in (*ids[:3], ids[4])] == [
        other[ids[0]],
        other[ids[1]],
        given[ids[2]][0],
        given[ids[4]][0],
    ]
    assert [r["id"] for r in test_client.get(f"{URL}/suspects").json()["items"]] == [ids[3], ids[4], ids[2]]
    undone = test_client.post("/api/projects/1/labels/bulk/undo", json={"token": done.json()["undo"]})
    assert undone.json()["restored"] == 2
    assert test_client.post(f"{URL}/accept", json={"min_score": 0.99}).json() == {"changed": 0, "undo": ""}
    checked(state, rows, status="running")
    assert code(test_client.post(f"{URL}/accept", json={"min_score": 0.8}), 409) == "mistakenness_running"


def test_the_labels_cannot_be_kept_while_a_check_runs(client):
    test_client, state = client
    checked(state, {}, status="running")
    assert code(test_client.post(f"{URL}/keep", json={"ids": ["x"]}), 409) == "mistakenness_running"


def test_an_offset_above_the_bound_is_refused_with_422_and_the_bound_itself_is_not(tmp_path):
    client, _ = make_client(tmp_path)
    url = "/api/projects/1/curation/mistakenness/suspects"
    assert client.get(url, params={"offset": OFFSET_MAX + 1}).status_code == 422
    assert client.get(url, params={"offset": 99999999999}).status_code == 422
    assert client.get(url, params={"offset": OFFSET_MAX}).status_code != 422
