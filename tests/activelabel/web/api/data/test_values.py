"""Editing the values of one image of a regression project (#619)."""

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task


@pytest.fixture
def scene(tmp_path):
    client, state = make_client(tmp_path)
    body = {"name": "R", "task": "regression", "classes": ["age", "height"]}
    assert client.post("/api/projects", json=body).status_code == 200
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(2)]
    assert upload(client, 1, paths).status_code == 200
    return client, state, [r.id for r in state.manifest(1).all()]


def revision_of(client, image_id, project=1):
    """The revision the labels of an image have now, as the image list gives it."""
    items = client.get(f"/api/projects/{project}/images").json()["items"]
    return next(i["revision"] for i in items if i["id"] == image_id)


def put(client, image_id, values, project=1, revision=None):
    body = {"values": values, "revision": revision or revision_of(client, image_id, project)}
    return client.put(f"/api/projects/{project}/images/{image_id}/values", json=body)


def test_a_value_is_set_changed_and_cleared(scene):
    client, state, ids = scene
    assert put(client, ids[0], {"height": 1.7, "age": 31}).json()["values"] == {"age": 31.0, "height": 1.7}
    assert put(client, ids[0], {"age": 32.5}).json()["values"] == {"age": 32.5, "height": 1.7}  # others stay
    assert put(client, ids[0], {"height": None}).json()["values"] == {"age": 32.5}
    saved = load_annotations(state.store.dir(1))
    assert saved is not None and saved.classes == ["age", "height"]
    assert [(lb.label, lb.value) for lb in saved.images[ids[0]]] == [("age", 32.5)]
    listed = client.get("/api/projects/1/images").json()["items"]
    assert {i["id"]: i["values"] for i in listed} == {ids[0]: {"age": 32.5}, ids[1]: {}}


def test_values_read_before_another_edit_are_refused_with_the_current_revision(scene):
    """#2643: two tabs open on one image: the second save does not overwrite the first without a warning."""
    client, _, ids = scene
    first = revision_of(client, ids[0])
    done = put(client, ids[0], {"age": 30}, revision=first).json()
    assert done["revision"] == revision_of(client, ids[0]) != first
    stale = put(client, ids[0], {"age": 99}, revision=first)
    assert stale.status_code == 409 and stale.json()["code"] == "labels_changed"
    assert stale.json()["params"]["revision"] == done["revision"]
    assert put(client, ids[0], {"age": 31}, revision=done["revision"]).json()["values"] == {"age": 31.0}


def test_a_bad_request_is_refused_with_a_code(scene):
    client, _, ids = scene
    assert put(client, ids[0], {"weight": 3}).json()["code"] == "target_unknown"
    assert put(client, "nope", {"age": 3}, revision="x").json()["code"] == "image_not_found"
    assert put(client, ids[0], {"age": "x"}).status_code == 422
    assert client.put(
        f"/api/projects/1/images/{ids[0]}/values",
        content='{"values": {"age": NaN}, "revision": "x"}',
        headers={"content-type": "application/json"},
    ).status_code in (400, 422)


def test_only_a_regression_project_has_values(tmp_path):
    client, state = make_client(tmp_path)
    assert (
        client.post(
            "/api/projects", json={"name": "C", "task": "classification", "classes": ["a"]}
        ).status_code
        == 200
    )
    assert upload(client, 1, [make_image(tmp_path / "s" / "a.png", seed=1, fmt="PNG")]).status_code == 200
    image_id = state.manifest(1).all()[0].id
    reply = put(client, image_id, {"a": 1}, revision="x")
    assert reply.status_code == 400 and reply.json()["code"] == "values_not_regression"


def predict(state, image_id, **values):
    """Write predicted values of one image, as a pre-annotation run of model m3 does (#712)."""
    project_dir = state.store.dir(1)
    found = load_annotations(project_dir) or AnnotationSet(Task.REGRESSION, ["age", "height"], {}, {})
    found.images[image_id] = [
        *found.images.get(image_id, []),
        *(Label(t, value=v, model="m3") for t, v in values.items()),
    ]
    save_annotations(project_dir, found)


def test_predicted_values_are_listed_as_suggestions(scene):
    client, state, ids = scene
    put(client, ids[0], {"age": 30})
    predict(state, ids[0], height=1.8)
    predict(state, ids[1], age=41.5)
    listed = {
        i["id"]: (i["values"], i["suggested"]) for i in client.get("/api/projects/1/images").json()["items"]
    }
    assert listed == {
        ids[0]: ({"age": 30.0}, {"height": {"value": 1.8, "model": "m3"}}),
        ids[1]: ({}, {"age": {"value": 41.5, "model": "m3"}}),
    }
    summary = client.get("/api/projects/1").json()["counts"]
    assert (summary["annotated"], summary["preannotated"]) == (0, 2)  # both wait for review


def test_typing_a_value_replaces_the_suggestion_of_that_target_only(scene):
    client, state, ids = scene
    predict(state, ids[0], age=41.5, height=1.8)
    reply = put(client, ids[0], {"age": 40}).json()
    assert reply["values"] == {"age": 40.0} and reply["suggested"] == {
        "height": {"value": 1.8, "model": "m3"}
    }


def test_a_suggestion_is_accepted_or_rejected_one_by_one(scene):
    client, state, ids = scene
    predict(state, ids[0], age=41.5, height=1.8)
    review = {"images": [ids[0]], "classes": ["age"]}
    accepted = client.post("/api/projects/1/preannotations/accept", json=review).json()
    assert accepted["images"] == 1 and accepted["backup"].endswith(".review.bak.json")
    review["classes"] = ["height"]
    rejected = client.post("/api/projects/1/preannotations/reject", json=review).json()
    assert rejected["images"] == 1 and rejected["backup"].endswith(".reject.bak.json")
    (item,) = [i for i in client.get("/api/projects/1/images").json()["items"] if i["id"] == ids[0]]
    assert (item["values"], item["suggested"]) == ({"age": 41.5}, {})


def test_the_suggestions_of_a_task_are_accepted_or_rejected_at_once(scene):
    client, state, ids = scene
    put(client, ids[0], {"age": 30})
    predict(state, ids[0], height=1.8)
    predict(state, ids[1], age=41.5, height=1.6)
    task = client.get("/api/projects/1/preannotations").json()["tasks"][0]
    assert (task["unlabeled"], task["unreviewed"], task["models"]) == (0, 2, ["m3"])
    rejected = client.post("/api/projects/1/preannotations/reject", json={"task": task["id"]}).json()
    assert rejected["images"] == 2 and rejected["backup"].endswith(".reject.bak.json")
    saved = load_annotations(state.store.dir(1)).images
    assert [(lb.label, lb.value, lb.model) for lb in saved[ids[0]]] == [
        ("age", 30.0, None)
    ]  # the person's stays
    assert ids[1] not in saved
    predict(state, ids[1], age=41.5)
    accepted = client.post("/api/projects/1/preannotations/accept", json={"task": task["id"]}).json()
    assert accepted["images"] == 1 and accepted["backup"].endswith(".review.bak.json")
    assert (
        client.post("/api/projects/1/preannotations/accept", json={"task": 99}).json()["code"]
        == "task_not_found"
    )
