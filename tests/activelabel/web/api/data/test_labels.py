import logging
import threading
from functools import partial
from types import SimpleNamespace

import pytest
from api_client import make_client, upload, wait_job
from sample_images import make_image

from activelabel.annotations import edit, links
from activelabel.fiftyone_bridge import app, views
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge import names as fiftyone_names
from activelabel.images import manifest as manifest_module
from activelabel.images.tags import set_tags
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.web.api.data import labels as labels_api

BOX = [0.1, 0.1, 0.3, 0.3]
POSE = [[0.2, 0.2, 2], [0.4, 0.4, 1]]
THREE = [[0.1, 0.1, 2], [0.2, 0.2, 2], [0.3, 0.3, 2]]
RING = [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.6]]]
REAL_REFRESH = labels_api.refresh_fiftyone  # the autouse fixture below replaces it in the tests


@pytest.fixture(autouse=True)
def refreshes(monkeypatch):
    """The FiftyOne refresh is recorded, never run (it must not load FiftyOne)."""
    calls = []
    monkeypatch.setattr(labels_api, "refresh_fiftyone", lambda *args: calls.append(args))
    return calls


def setup(tmp_path, task="detection", classes=("cat", "dog")):
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, list(classes))
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    return client, state, ids


def url(image_id):
    return f"/api/projects/1/images/{image_id}/labels"


def save(client, image_id, labels, revision=None, **extra):
    if revision is None:
        revision = client.get(url(image_id)).json()["revision"]
    return client.put(url(image_id), json={"labels": labels, "revision": revision, **extra})


def saved_model(state, number=1):
    card = state.store.dir(1) / "models" / f"m{number}" / "model.json"
    card.parent.mkdir(parents=True)
    card.write_text("{}", encoding="utf-8")
    return card


def refresh(folder, labels=None):
    REAL_REFRESH(folder, 1, "img", Task.DETECTION, labels or [])


def broken(folder, project_id):
    raise RuntimeError("database down")


def test_get_without_labels_and_with_labels(tmp_path):
    client, _, ids = setup(tmp_path)
    empty = client.get(url(ids[0]))
    assert empty.status_code == 200
    assert empty.json() == {
        "labels": [],
        "annotated": False,
        "in_progress": False,
        "classes": ["cat", "dog"],
        "class_colors": {},
        "keypoints": {"names": [], "flip_pairs": None, "skeleton": []},
        "attributes": [],
        "revision": edit.revision([]),
        "tags": [],
    }
    saved = save(client, ids[0], [{"label": "cat", "bbox": BOX}]).json()
    got = client.get(url(ids[0])).json()
    assert got["labels"] == saved["labels"] and got["revision"] == saved["revision"]
    assert got["labels"][0]["bbox"] == BOX
    assert client.get(url(ids[1])).json()["labels"] == []


def test_without_schema_the_annotator_gets_only_the_labels(tmp_path):
    """#1957: the annotator has the classes from the project; each image answers only its labels."""
    client, _, ids = setup(tmp_path)
    saved = save(client, ids[0], [{"label": "cat", "bbox": BOX}]).json()
    lean = client.get(url(ids[0]), params={"schema": "false"}).json()
    assert lean == {
        "labels": saved["labels"],
        "annotated": True,
        "in_progress": False,
        "revision": saved["revision"],
        "tags": [],
        "history": saved["history"],
    }


def test_labels_of_a_page_in_one_call(tmp_path):
    """#1957: the gallery reads the labels of its cards in one call, with the classes once."""
    client, _, ids = setup(tmp_path)
    save(client, ids[0], [{"label": "cat", "bbox": BOX}, {"label": "dog", "bbox": BOX}])
    got = client.get("/api/projects/1/labels", params={"ids": f"{ids[0]},{ids[1]},nope,{ids[0]}"}).json()
    assert got["images"] == {
        ids[0]: [{"label": "cat", "bbox": BOX}, {"label": "dog", "bbox": BOX}],
        ids[1]: [],
        "nope": [],
    }
    assert got["classes"] == ["cat", "dog"] and got["attributes"] == [] and "class_colors" in got
    assert client.get("/api/projects/1/labels").json()["images"] == {}
    too_many = client.get("/api/projects/1/labels", params={"ids": ",".join(f"i{n}" for n in range(201))})
    assert too_many.status_code == 400 and too_many.json()["code"] == "too_many_images"
    assert client.get("/api/projects/9/labels", params={"ids": ids[0]}).status_code == 404


def test_unknown_image_and_project(tmp_path):
    client, _, _ = setup(tmp_path)
    r = client.get(url("nope"))
    assert r.status_code == 404 and r.json()["code"] == "image_not_found"
    assert client.get("/api/projects/9/images/x/labels").status_code == 404
    assert save(client, "nope", [], revision="x").json()["code"] == "image_not_found"


def test_a_score_that_is_not_a_number_is_refused_and_nothing_is_saved(tmp_path):
    client, _, ids = setup(tmp_path)
    revision = client.get(url(ids[0])).json()["revision"]
    label = '{"label": "cat", "bbox": [0.1, 0.1, 0.3, 0.3], "score": NaN}'
    body = f'{{"labels": [{label}], "revision": "{revision}"}}'
    response = client.put(url(ids[0]), content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == 422 and response.json()["code"] == "validation_error"
    assert client.get(url(ids[0])).json()["labels"] == []
    assert client.get("/api/projects/1/review").status_code == 200


def test_revision_changes_when_the_labels_change(tmp_path):
    client, _, ids = setup(tmp_path)
    first = client.get(url(ids[0])).json()["revision"]
    second = save(client, ids[0], [{"label": "cat", "bbox": BOX}]).json()["revision"]
    third = save(client, ids[0], [{"label": "cat", "bbox": [0.2, 0.1, 0.3, 0.3]}]).json()["revision"]
    assert len({first, second, third}) == 3


def test_put_detection_is_stored_and_returns_labels_revision_classes(tmp_path, refreshes):
    client, state, ids = setup(tmp_path)
    saved_model(state)
    r = save(client, ids[0], [{"label": "CAT", "bbox": BOX, "track": 3, "score": 0.8, "model": "m1"}])
    assert r.status_code == 200, r.text
    body = r.json()
    only = body["labels"][0]
    assert (only["label"], only["bbox"], only["track"]) == ("cat", BOX, 3)
    assert (only["score"], only["model"]) == (0.8, "m1")
    assert body["classes"] == ["cat", "dog"]
    assert body["revision"] == client.get(url(ids[0])).json()["revision"]
    stored = load_annotations(state.store.dir(1)).images[ids[0]]
    assert stored[0].label == "cat" and stored[0].track == 3
    assert len(refreshes) == 1
    project_dir, project_id, image_id, task, labels = refreshes[0]
    assert (project_id, image_id, task) == (1, ids[0], Task.DETECTION) and labels[0].label == "cat"
    assert project_dir == state.store.dir(1)


def test_4072_the_origin_of_a_label_is_settled_by_the_server(tmp_path):
    """Accepted one by one: confirmed; changed: corrected; a client cannot write an unchecked batch label."""
    client, state, ids = setup(tmp_path)
    saved_model(state)
    save(client, ids[0], [{"label": "cat", "bbox": BOX, "score": 0.8, "model": "m1"}])
    accepted = save(client, ids[0], [{"label": "cat", "bbox": BOX, "source": "confirmed"}]).json()["labels"]
    assert accepted[0]["source"] == "confirmed" and "score" not in accepted[0]
    again = save(client, ids[0], [{"label": "cat", "bbox": BOX}]).json()["labels"]
    assert again[0]["source"] == "confirmed"  # sent back unchanged: it keeps its origin
    moved = [{"label": "cat", "bbox": [0.2, 0.1, 0.3, 0.3], "source": "confirmed"}]
    assert save(client, ids[0], moved).json()["labels"][0]["source"] == "corrected"
    forged = save(client, ids[1], [{"label": "dog", "bbox": BOX, "source": "accepted_batch"}]).json()[
        "labels"
    ]
    assert forged[0]["source"] == "corrected"
    unknown = save(client, ids[1], [{"label": "dog", "bbox": BOX, "source": "human"}])
    assert unknown.status_code == 422
    assert load_annotations(state.store.dir(1)).images[ids[0]][0].source == "corrected"


def test_put_keeps_the_attribute_values_that_fit_the_project(tmp_path):
    """#702: a label edited in ActiveLabel keeps its attribute values; values that do not fit are dropped."""
    client, state, ids = setup(tmp_path)
    attrs = [
        {"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["cat"]},
        {"name": "parked", "type": "bool"},
    ]
    assert client.patch("/api/projects/1", json={"attributes": attrs}).status_code == 200
    values = {"color": "BLUE", "parked": True, "unknown": "x"}
    r = save(
        client,
        ids[0],
        [
            {"label": "cat", "bbox": BOX, "attributes": values},
            {"label": "dog", "bbox": BOX, "attributes": {"color": "blue", "parked": False}},
        ],
    )
    assert r.status_code == 200, r.text
    cat, dog = load_annotations(state.store.dir(1)).images[ids[0]]
    assert cat.attributes == {"color": "blue", "parked": True}
    assert dog.attributes is None  # a dog has no color and False is the default
    got = client.get(url(ids[0])).json()
    assert got["labels"][0]["attributes"] == {"color": "blue", "parked": True}
    assert [a["name"] for a in got["attributes"]] == ["color", "parked"]


def test_put_empty_list_keeps_the_image_listed(tmp_path):
    client, state, ids = setup(tmp_path)
    save(client, ids[0], [{"label": "cat", "bbox": BOX}])
    r = save(client, ids[0], [])
    assert r.status_code == 200 and r.json()["labels"] == []
    assert load_annotations(state.store.dir(1)).images[ids[0]] == []
    listed = client.get("/api/projects/1/images").json()["items"]
    assert {item["id"] for item in listed} == set(ids)


def test_an_image_drawn_in_the_annotator_is_in_progress_until_finished(tmp_path):
    """#3563: complete=false: in progress; complete=true: finished; no flag keeps the mark."""
    client, state, ids = setup(tmp_path)
    box = [{"label": "cat", "bbox": BOX}]
    drawing = save(client, ids[0], box, complete=False).json()
    assert drawing["in_progress"] is True and drawing["annotated"] is True
    assert client.get(url(ids[0])).json()["in_progress"] is True
    listed = {item["id"]: item for item in client.get("/api/projects/1/images").json()["items"]}
    assert listed[ids[0]]["in_progress"] is True and listed[ids[1]]["in_progress"] is False
    two = save(client, ids[0], [*box, {"label": "dog", "bbox": BOX}]).json()
    assert two["in_progress"] is True, "a save without the flag keeps the mark"
    done = save(client, ids[0], two["labels"], complete=True).json()
    assert done["in_progress"] is False and done["revision"] == two["revision"]
    assert not (state.store.dir(1) / "in_progress.json").read_text().count(ids[0])
    assert save(client, ids[1], box).json()["in_progress"] is False, "another writer: annotated"


def test_an_image_with_no_shape_is_never_in_progress(tmp_path):
    """#3563: deleting the last shape, or saving an empty list, drops the mark."""
    client, _, ids = setup(tmp_path)
    save(client, ids[0], [{"label": "cat", "bbox": BOX}], complete=False)
    emptied = save(client, ids[0], [], annotated=False, complete=False).json()
    assert emptied["in_progress"] is False and emptied["annotated"] is False
    assert client.get(url(ids[0])).json()["in_progress"] is False


def test_the_no_objects_mark_is_taken_off_with_annotated_false(tmp_path):
    """#3522: an image marked "no objects" goes back to "not annotated", and the mark can be put back."""
    client, state, ids = setup(tmp_path)
    assert client.get(url(ids[0])).json()["annotated"] is False
    marked = save(client, ids[0], [])
    assert marked.json()["annotated"] is True and client.get(url(ids[0])).json()["annotated"] is True
    off = save(client, ids[0], [], annotated=False)
    assert off.status_code == 200 and off.json()["annotated"] is False
    assert ids[0] not in load_annotations(state.store.dir(1)).images
    assert client.get(url(ids[0])).json()["annotated"] is False
    kept = save(client, ids[0], [{"label": "cat", "bbox": BOX}], annotated=False)
    assert kept.json()["annotated"] is True, "labels are kept: the flag only matters for an empty list"


def test_put_segmentation(tmp_path):
    client, _, ids = setup(tmp_path, "segmentation")
    r = save(client, ids[0], [{"label": "cat", "polygons": RING}])
    assert r.status_code == 200 and r.json()["labels"][0]["polygons"] == RING
    hole = [[[0.3, 0.2], [0.45, 0.2], [0.45, 0.4]]]
    r = save(client, ids[0], [{"label": "cat", "polygons": RING, "holes": hole}], r.json()["revision"])
    assert r.status_code == 200 and r.json()["labels"][0]["holes"] == hole


def test_put_keypoints(tmp_path):
    client, _, ids = setup(tmp_path, "keypoints")
    r = save(client, ids[0], [{"label": "cat", "bbox": BOX, "keypoints": POSE}])
    assert r.status_code == 200 and r.json()["labels"][0]["keypoints"] == POSE
    fixed = save(client, ids[0], [{"label": "cat", "bbox": BOX, "keypoints": POSE, "box_fixed": True}])
    assert fixed.json()["labels"][0]["box_fixed"] is True, "#3373: a box adjusted by hand is kept so"
    assert "box_fixed" not in r.json()["labels"][0]


def test_put_classification(tmp_path):
    client, _, ids = setup(tmp_path, "classification")
    r = save(client, ids[0], [{"label": "dog"}])
    assert r.status_code == 200 and r.json()["labels"][0]["label"] == "dog"
    two = save(client, ids[1], [{"label": "dog"}, {"label": "cat"}])
    assert two.status_code == 400 and two.json()["params"]["problem"] == "multiple_classes"


def test_stale_revision_is_a_conflict(tmp_path, refreshes):
    client, _, ids = setup(tmp_path)
    stale = client.get(url(ids[0])).json()["revision"]
    current = save(client, ids[0], [{"label": "cat", "bbox": BOX}]).json()["revision"]
    refreshes.clear()
    r = save(client, ids[0], [{"label": "dog", "bbox": BOX}], revision=stale)
    assert r.status_code == 409 and r.json()["code"] == "labels_changed"
    assert r.json()["params"]["revision"] == current
    assert refreshes == []


def test_new_class_is_a_conflict_unless_added(tmp_path):
    client, state, ids = setup(tmp_path)
    r = save(client, ids[0], [{"label": "bird", "bbox": BOX}, {"label": "Fish", "bbox": BOX}])
    assert r.status_code == 409 and r.json()["code"] == "classes_new"
    assert r.json()["params"] == {"classes": ["bird", "Fish"], "count": 2}
    ok = save(client, ids[0], [{"label": "bird", "bbox": BOX}], add_classes=True)
    assert ok.status_code == 200 and ok.json()["classes"] == ["cat", "dog", "bird"]
    assert state.store.get(1).classes == ["cat", "dog", "bird"]


@pytest.mark.parametrize(
    ("task", "labels", "problem"),
    [
        ("detection", [{"label": "cat", "bbox": [0.1, 0.1, 0.0, 0.3]}], "box_invalid"),
        ("detection", [{"label": "cat", "bbox": [0.8, 0.1, 0.4, 0.3]}], "outside_image"),
        (
            "segmentation",
            [{"label": "cat", "polygons": [[[0.1, 0.1], [0.5, 0.1]]]}],
            "polygon_too_few_points",
        ),
        ("keypoints", [{"label": "cat", "keypoints": [[0.2, 0.2, 3], [0.4, 0.4, 1]]}], "shape_invalid"),
        ("keypoints", [{"label": "cat", "keypoints": [[0.2, 0.2], [0.4, 0.4]]}], "shape_invalid"),
        ("detection", [{"label": "cat", "bbox": BOX, "polygons": RING}], "geometry_not_for_task"),
        ("detection", [{"label": " ", "bbox": BOX}], "shape_invalid"),
    ],
)
def test_invalid_labels_are_a_400(tmp_path, refreshes, task, labels, problem):
    client, _, ids = setup(tmp_path, task)
    stamp = client.get(url(ids[0])).json()["revision"]
    r = save(client, ids[0], labels, revision=stamp)
    assert r.status_code == 400 and r.json()["code"] == "labels_invalid"
    params = r.json()["params"]
    assert params["problem"] == problem and params["count"] == 1 and params["index"] == 1
    assert params["problems"] == [{"index": 0, "problem": problem}]
    assert client.get(url(ids[0])).json()["revision"] == stamp and refreshes == []


def test_keypoint_count_must_match_the_other_images(tmp_path):
    client, _, ids = setup(tmp_path, "keypoints")
    assert save(client, ids[0], [{"label": "cat", "keypoints": THREE}]).status_code == 200
    r = save(client, ids[1], [{"label": "cat", "keypoints": POSE}])
    assert r.status_code == 400 and r.json()["params"]["problem"] == "keypoints_count_mismatch"


def _held(release, progress):
    """A job that runs until ``release`` is set."""
    release.wait(10)


@pytest.mark.parametrize("kind", ["sync_apply", "annotate_pull"])
def test_put_waits_for_a_job_that_rewrites_the_labels(tmp_path, kind):
    client, state, ids = setup(tmp_path)
    release = threading.Event()
    job = state.jobs.submit(1, kind, partial(_held, release))
    try:
        r = save(client, ids[0], [{"label": "cat", "bbox": BOX}])
        assert (
            r.status_code == 409 and r.json()["code"] == "busy_labels" and r.json()["params"] == {"job": kind}
        )
        bulk = client.post(
            "/api/projects/1/labels/bulk", json={"ids": [ids[0]], "label": "dog", "mode": "replace"}
        )
        assert bulk.status_code == 409 and bulk.json()["code"] == "busy_labels"
        assert load_annotations(state.store.dir(1)) is None
    finally:
        release.set()
        wait_job(client, 1, job.id)


@pytest.mark.parametrize("kind", ["analyze", "import_folder", "video_task", "sync_plan", "annotate_send"])
def test_put_saves_while_a_job_that_keeps_the_labels_runs(tmp_path, kind):
    # #3860: an analysis of Curation, an import or a video turned into a task do not stop the annotator
    client, state, ids = setup(tmp_path)
    release = threading.Event()
    job = state.jobs.submit(1, kind, partial(_held, release))
    try:
        r = save(client, ids[0], [{"label": "cat", "bbox": BOX}])
        assert r.status_code == 200, r.text
        assert [lb.label for lb in load_annotations(state.store.dir(1)).images[ids[0]]] == ["cat"]
        assert [j.id for j in state.jobs.active(1)] == [job.id]
    finally:
        release.set()
        wait_job(client, 1, job.id)


def test_a_put_marks_the_image_in_a_linked_project(tmp_path):
    client, state, ids = setup(tmp_path)
    folder = state.store.dir(1)
    entry = {"key": "1:0", "base": links.label_hash([])}
    links.save_link(folder, "cvat", links.new_link("http://cvat", "7", "P", {ids[0]: entry}))
    body = save(client, ids[0], [{"label": "cat", "bbox": BOX}]).json()
    saved = [Label.from_dict(item) for item in body["labels"]]
    assert links.get_link(folder, "cvat")["items"][ids[0]]["edited"] == links.label_hash(saved)


def test_refresh_without_a_recorded_dataset_never_touches_fiftyone(tmp_path, monkeypatch):
    called = []
    monkeypatch.setattr(bridge_datasets, "existing_dataset", lambda *args: called.append(args))
    refresh(tmp_path)
    assert called == [] and not (tmp_path / "fiftyone.json").exists()


def test_refresh_shows_the_labels_in_the_dataset(tmp_path, monkeypatch):
    fiftyone_names.record_name(tmp_path, "pets")
    dataset = SimpleNamespace(name="pets")
    shown = []
    monkeypatch.setattr(bridge_datasets, "existing_dataset", lambda folder, project_id: dataset)
    monkeypatch.setattr(views, "show_project_labels", lambda *args: shown.append(args) or True)
    refreshed = []
    monkeypatch.setattr(app, "refresh_app", refreshed.append)
    labels = [Label("cat", bbox=BOX)]
    refresh(tmp_path, labels)
    assert shown == [(dataset, "img", Task.DETECTION, labels)]
    assert refreshed == [dataset]  # the App that shows it reads it again (#807)


def test_refresh_leaves_the_app_alone_when_the_sample_kept_its_app_edits(tmp_path, monkeypatch):
    fiftyone_names.record_name(tmp_path, "pets")
    monkeypatch.setattr(
        bridge_datasets, "existing_dataset", lambda folder, project_id: SimpleNamespace(name="pets")
    )
    monkeypatch.setattr(views, "show_project_labels", lambda *args: False)
    refreshed = []
    monkeypatch.setattr(app, "refresh_app", refreshed.append)
    refresh(tmp_path)
    assert refreshed == []


def test_refresh_skips_a_dataset_that_does_not_exist(tmp_path, monkeypatch):
    fiftyone_names.record_name(tmp_path, "pets")
    shown = []
    monkeypatch.setattr(bridge_datasets, "existing_dataset", lambda folder, project_id: None)
    monkeypatch.setattr(views, "show_project_labels", lambda *args: shown.append(args))
    refresh(tmp_path)
    assert shown == []


def test_refresh_swallows_an_error(tmp_path, monkeypatch, caplog):
    fiftyone_names.record_name(tmp_path, "pets")
    monkeypatch.setattr(bridge_datasets, "existing_dataset", broken)
    with caplog.at_level(logging.WARNING):
        refresh(tmp_path)
    assert "Could not show the edited labels" in caplog.text


def test_get_returns_the_image_tags_and_put_keeps_the_label_tags(tmp_path):
    client, state, ids = setup(tmp_path)
    set_tags(state.store.dir(1), {ids[0]: ["check"]})
    assert client.get(url(ids[0])).json()["tags"] == ["check"]
    assert client.get(url(ids[1])).json()["tags"] == []
    sent = [{"label": "cat", "bbox": BOX, "tags": ["hard"]}]
    saved = save(client, ids[0], sent)
    assert saved.status_code == 200, saved.text
    assert saved.json()["labels"][0]["tags"] == ["hard"]
    assert load_annotations(state.store.dir(1)).images[ids[0]][0].tags == ["hard"]
    assert client.get(url(ids[0])).json()["labels"][0]["tags"] == ["hard"]
    plain = save(client, ids[1], [{"label": "dog", "bbox": BOX}]).json()
    assert "tags" not in plain["labels"][0]


def test_get_labels_carries_the_keypoint_schema_for_the_viewer(tmp_path):
    client, _, ids = setup(tmp_path, "keypoints")
    patch = {"keypoint_names": ["a", "b"], "keypoint_flip_pairs": [[0, 1]], "keypoint_skeleton": [[0, 1]]}
    assert client.patch("/api/projects/1", json=patch).status_code == 200
    assert client.get(url(ids[0])).json()["keypoints"] == {
        "names": ["a", "b"],
        "flip_pairs": [[0, 1]],
        "skeleton": [[0, 1]],
    }


def test_a_box_without_an_outline_is_saved_in_a_segmentation_project_as_a_box_to_segment(tmp_path):
    """The box waits for "Masks from boxes" (#1932); an invalid box is still refused."""
    client, _, ids = setup(tmp_path, task="segmentation")
    assert save(client, ids[0], [{"label": "cat", "bbox": [0.1, 0.1, 0.5, 0.5]}]).status_code == 200
    bad = save(client, ids[1], [{"label": "cat", "bbox": [0.1, 0.1, 0.0, 0.5]}])
    assert bad.status_code == 400 and bad.json()["code"] == "labels_invalid"
    assert client.get("/api/projects/1/box-masks").json()["tasks"][0]["boxes"] == 1


def test_reading_and_saving_one_image_build_no_record_of_the_others(tmp_path, monkeypatch):
    """#2141: each GET and PUT rebuilt the record of every image of the project to check that one exists."""
    client, _, ids = setup(tmp_path)
    monkeypatch.setattr(manifest_module, "_record", lambda item: pytest.fail("a record was built"))
    read = client.get(url(ids[0])).json()
    body = {"revision": read["revision"], "labels": [{"label": "cat", "bbox": [0.1, 0.1, 0.2, 0.2]}]}
    assert client.put(url(ids[0]), json=body).status_code == 200
    assert client.get(url("0" * 16)).status_code == 404


@pytest.mark.parametrize("score", [7, -3, 1.01])
def test_a_confidence_out_of_0_to_1_is_refused(tmp_path, score):
    client, state, ids = setup(tmp_path)
    answer = save(client, ids[0], [{"label": "cat", "bbox": BOX, "score": score}])
    assert answer.status_code == 422 and answer.json()["code"] == "validation_error"
    assert load_annotations(state.store.dir(1)) is None


def test_a_label_may_name_only_a_saved_model_or_the_one_it_had(tmp_path):
    client, state, ids = setup(tmp_path)
    ghost = save(
        client,
        ids[0],
        [{"label": "cat", "bbox": BOX}, {"label": "dog", "bbox": BOX, "score": 1, "model": "ghost-999"}],
    )
    assert ghost.status_code == 422
    assert ghost.json()["code"] == "label_model_unknown" and ghost.json()["params"] == {
        "index": 2,
        "model": "ghost-999",
    }
    assert client.get("/api/projects/1/review").json()["models"] == []
    card = saved_model(state)
    kept = save(client, ids[0], [{"label": "cat", "bbox": BOX, "score": 0.8, "model": "m1"}])
    assert kept.status_code == 200 and kept.json()["labels"][0]["model"] == "m1"
    card.unlink()  # the model was deleted: its pre-annotations stay, as GET gives them
    again = save(client, ids[0], kept.json()["labels"] + [{"label": "dog", "bbox": BOX}])
    assert again.status_code == 200
    assert save(client, ids[1], kept.json()["labels"]).json()["code"] == "label_model_unknown"


def test_an_image_holds_at_most_max_labels(tmp_path, monkeypatch):
    monkeypatch.setattr(labels_api, "MAX_LABELS", 3)
    client, state, ids = setup(tmp_path)
    assert save(client, ids[0], [{"label": "cat", "bbox": BOX}] * 3).status_code == 200
    answer = save(client, ids[0], [{"label": "cat", "bbox": BOX}] * 4)
    assert answer.status_code == 422
    assert answer.json()["code"] == "too_many_labels" and answer.json()["params"] == {"limit": 3}


def test_4493_a_track_holds_one_shape_per_image(tmp_path, monkeypatch):
    client, state, ids = setup(tmp_path)
    twice = [
        {"label": "cat", "bbox": BOX, "track": 3},
        {"label": "dog", "bbox": BOX},
        {"label": "cat", "bbox": BOX, "track": 3},
    ]
    answer = save(client, ids[0], twice)
    assert answer.status_code == 400
    assert answer.json()["code"] == "track_twice_on_image" and answer.json()["params"] == {
        "index": 3,
        "track": 3,
    }
    assert load_annotations(state.store.dir(1)) is None, "nothing is saved"
    assert save(client, ids[0], [twice[0], {"label": "cat", "bbox": BOX, "track": 4}]).status_code == 200
    with monkeypatch.context() as patch:  # an old import gave a track twice on this image
        patch.setattr(labels_api, "_check_tracks_once", lambda *args: None)
        assert save(client, ids[1], twice).status_code == 200
    assert save(client, ids[1], twice).status_code == 200, "the image can still be saved as it was"
    more = [*twice, {"label": "dog", "bbox": BOX, "track": 5}, {"label": "dog", "bbox": BOX, "track": 5}]
    assert save(client, ids[1], more).json()["params"] == {"index": 5, "track": 5}, "a new pair is refused"


def test_4245_each_label_says_who_how_and_when_and_the_class_keeps_its_history(tmp_path):
    client, _, ids = setup(tmp_path, task="classification")
    first = save(client, ids[0], [{"label": "cat"}]).json()
    stamp = first["history"]["stamps"][0]
    assert stamp["by"] == "human" and "via" not in stamp and stamp["at"]
    second = save(client, ids[0], [{"label": "dog"}]).json()["history"]
    assert second["history"] == [
        {
            "class": "cat",
            "source": "human",
            "replaced_at": second["stamps"][0]["at"],
            "at": stamp["at"],
            "replaced_by": "human",
        }
    ]
    assert client.get(url(ids[0])).json()["history"] == second
    assert "history" not in client.get(url(ids[1])).json()  # an image never changed shows nothing


def test_4245_a_rejected_suggestion_is_listed_until_it_is_forgotten(tmp_path):
    client, state, ids = setup(tmp_path, task="classification")
    folder = state.store.dir(1)
    save_annotations(
        folder, AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], {ids[0]: [Label("dog", score=0.7)]}, {})
    )
    told = save(client, ids[0], [{"label": "cat"}], complete=True).json()["history"]
    assert told["live"] == [{"class": "dog", "at": told["rejected"][0]["at"], "count": 1, "model": None}]
    assert told["checked_at"]
    forget = f"/api/projects/1/images/{ids[0]}/rejected/forget"
    answer = client.post(forget, json={"label": "dog"}).json()
    assert answer["forgotten"] is True and "live" not in answer["history"]
    assert answer["history"]["rejected"][0]["forgotten_at"]
    assert client.post(forget, json={"label": "dog"}).json()["forgotten"] is False
