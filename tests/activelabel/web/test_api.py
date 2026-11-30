import tempfile
import time
from pathlib import Path

import numpy as np
from api_client import make_client, upload
from fastapi.testclient import TestClient
from pymongo.errors import ServerSelectionTimeoutError
from sample_images import make_corrupt, make_image

from activelabel import fiftyone_bridge, optional
from activelabel.curation import similarity, uniqueness
from activelabel.fiftyone_names import record_name
from activelabel.images.tags import load_tags, set_tags
from activelabel.labels import AnnotationSet, Label, save_annotations
from activelabel.storage import write_json
from activelabel.tasks import Task
from activelabel.training.models import ModelStore
from activelabel.web import api


def wait_job(client, project_id, job_id, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        job = next(j for j in client.get(f"/api/projects/{project_id}/jobs").json() if j["id"] == job_id)
        if job["status"] in ("done", "failed", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError("job did not finish")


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


def test_images_upload_list_exclude_delete(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)]
    paths.append(make_corrupt(tmp_path / "in/bad.jpg"))
    report = upload(client, 1, paths, ["a/0.png", "a/1.png", "2.png", "bad.jpg"]).json()
    assert report["added"] == 3
    assert [r["reason"] for r in report["rejected"]] == ["corrupt"]
    assert upload(client, 1, paths[:1]).json()["duplicates"] == ["0.png"]
    page = client.get("/api/projects/1/images", params={"limit": 2}).json()
    assert page["total"] == 3 and len(page["items"]) == 2 and "file" not in page["items"][0]
    first = page["items"][0]["id"]
    assert client.get(f"/api/projects/1/images/{first}/thumb").headers["content-type"] == "image/jpeg"
    assert client.get(f"/api/projects/1/images/{first}/file").status_code == 200
    assert client.get("/api/projects/1/images/nope/thumb").status_code == 404
    assert client.post(
        "/api/projects/1/images/exclude", json={"ids": [first], "reason": "blurry"}
    ).json() == {"changed": 1}
    assert client.get("/api/projects/1/images", params={"status": "excluded"}).json()["total"] == 1
    assert client.get("/api/projects/1").json()["counts"]["excluded"] == 1
    assert client.post("/api/projects/1/images/restore", json={"ids": [first]}).json() == {"changed": 1}
    assert client.post("/api/projects/1/images/delete", json={"ids": [first]}).status_code == 400
    assert client.post("/api/projects/1/images/delete", json={"ids": [first], "confirm": True}).json() == {
        "deleted": 1
    }
    assert client.get("/api/projects/1").json()["counts"]["images"] == 2


def test_deleting_an_image_removes_its_tags(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    first, second = (item["id"] for item in client.get("/api/projects/1/images").json()["items"])
    folder = state.store.dir(1)
    set_tags(folder, {first: ["check"], second: ["blurry"]})
    reply = client.post("/api/projects/1/images/delete", json={"ids": [first], "confirm": True})
    assert reply.json() == {"deleted": 1}
    assert load_tags(folder) == {second: ["blurry"]}


def test_folder_import_is_a_job(tmp_path):
    root = tmp_path / "data"
    make_image(root / "set/a.png")
    client, _ = make_client(tmp_path, import_root=root)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    job = client.post("/api/projects/1/images/folder", json={"path": str(root / "set")}).json()
    done = wait_job(client, 1, job["id"])
    assert done["status"] == "done" and done["result"]["added"] == 1
    outside = client.post("/api/projects/1/images/folder", json={"path": str(tmp_path)})
    assert outside.status_code == 400 and "import root" in outside.json()["detail"]  # at once, no job
    missing = client.post("/api/projects/1/images/folder", json={"path": str(root / "nope")})
    assert missing.status_code == 400 and "Not a folder" in missing.json()["detail"]
    assert len(client.get("/api/projects/1/jobs").json()) == 1


def test_folder_import_off_without_root(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    response = client.post("/api/projects/1/images/folder", json={"path": str(tmp_path)})
    assert response.status_code == 400 and "ACTIVELABEL_IMPORT_ROOT" in response.json()["detail"]


def test_cancel_unknown_job(tmp_path):
    client, _ = make_client(tmp_path)
    assert client.post("/api/jobs/nope/cancel").status_code == 404


def test_steps_need_images(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Empty", "task": "detection"})
    analyze = client.post("/api/projects/1/curation/analyze", json={})
    assert analyze.status_code == 400 and "images" in analyze.json()["detail"]
    files = [("files", ("a.json", b"{}"))]
    assert client.post("/api/projects/1/annotations", files=files).status_code == 400


def test_deleting_a_project_drops_its_fiftyone_dataset(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    record_name(state.store.dir(1), "activelabel-1-abc12345")
    dropped = []
    monkeypatch.setattr(api, "drop_fiftyone_dataset", lambda *args: dropped.append(args))
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).status_code == 200
    assert dropped == [(state.store.dir(1), 1, "activelabel-1-abc12345")]


def test_deleting_a_project_touches_fiftyone_only_when_it_has_a_dataset(tmp_path, monkeypatch):
    dropped = []
    monkeypatch.setattr(api, "drop_fiftyone_dataset", lambda *args: dropped.append(args[2]))
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Never", "task": "detection"})
    client.post("/api/projects", json={"name": "Used", "task": "detection"})
    record_name(state.store.dir(2), "activelabel-2-abcd1234")
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Never"}).status_code == 200
    assert dropped == []  # no FiftyOne for a project that never used it
    assert client.request("DELETE", "/api/projects/2", json={"confirm_name": "Used"}).status_code == 200
    assert dropped == ["activelabel-2-abcd1234"]


def _database_down(project_dir, project_id):
    raise ServerSelectionTimeoutError("127.0.0.1:27017: connection refused, Timeout: 30s")


def test_pull_exclusions_when_the_fiftyone_database_does_not_answer(tmp_path, monkeypatch):
    """#535: the server answered a bare "Internal Server Error" and the interface showed "HTTP 500"."""
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    monkeypatch.setattr(fiftyone_bridge, "existing_dataset", _database_down)
    quiet = TestClient(client.app, raise_server_exceptions=False)  # the server still logs the traceback
    answer = quiet.post("/api/projects/1/fiftyone/pull-exclusions")
    assert answer.status_code == 503
    assert answer.json()["code"] == "fiftyone_unavailable"


def _assert_not_installed(response):
    assert response.status_code == 501, response.text
    body = response.json()
    assert body["code"] == "fiftyone_not_installed"
    assert body["params"] == {"install": optional.FIFTYONE_INSTALL}


def test_open_fiftyone_and_pull_exclusions_answer_501_without_fiftyone(tmp_path, monkeypatch):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    monkeypatch.setattr(optional, "FIFTYONE", False)
    _assert_not_installed(client.post("/api/projects/1/fiftyone", json={}))
    _assert_not_installed(client.post("/api/projects/1/fiftyone/pull-exclusions"))


def test_deleting_a_project_without_fiftyone_does_not_start_its_database(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cats", "task": "detection"})
    record_name(state.store.dir(1), "activelabel-1-abc12345")
    dropped = []
    monkeypatch.setattr(api, "FIFTYONE", False)
    monkeypatch.setattr(api, "drop_fiftyone_dataset", lambda *args: dropped.append(args))
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "Cats"}).status_code == 200
    assert dropped == []


class Recorder:
    """A stand-in for the progress handle of a job: keeps what it was told."""

    def __init__(self):
        self.calls = []

    def update(self, done=None, total=None, message=None):
        self.calls.append((done, total, message))

    def share(self, start, end, message=None):
        return lambda done, count: self.calls.append((start, end, message, done, count))


def test_opening_fiftyone_reports_stages_up_to_the_whole_bar(tmp_path, monkeypatch):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "p", "task": "detection", "classes": ["cat"]})
    seen = {}

    def sync(project, manifest, annotations, on_progress=None):
        seen["on_progress"] = on_progress
        return "dataset"

    monkeypatch.setattr(fiftyone_bridge, "sync_dataset", sync)
    monkeypatch.setattr(
        fiftyone_bridge, "launch_app", lambda *args, **kwargs: "http://localhost:5183/datasets/x"
    )
    progress = Recorder()
    project, manifest = state.project(1), state.manifest(1)
    result = api._open_fiftyone_job(project, manifest, state.store.dir(1), None, None, None, progress)
    assert result == {"url": "http://localhost:5183/datasets/x", "view": "", "step": "curation"}
    assert progress.calls[0] == (0, 100, "Preparing the FiftyOne dataset")
    assert [c for c in progress.calls if c[2] == "Opening the FiftyOne App"] == [
        (75, None, "Opening the FiftyOne App")
    ]
    assert progress.calls[-1] == (100, None, None)
    seen["on_progress"](5, 10)  # the dataset stage fills the first 70 of the 100
    assert progress.calls[-1] == (0, 70, "Preparing the FiftyOne dataset", 5, 10)


def test_images_sort_and_filter_by_uniqueness(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(4)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    url = "/api/projects/1/images"
    assert "uniqueness" not in client.get(url).json()["items"][0]
    scores = {ids[0]: 0.9, ids[1]: 0.1, ids[2]: 0.5}  # the fourth image has no score
    uniqueness.UniquenessStore(state.store.dir(1)).update(status="done", scores=scores)

    def order(query):
        return [i["id"] for i in client.get(f"{url}?{query}").json()["items"]]

    assert order("sort=uniqueness_desc") == [ids[0], ids[2], ids[1], ids[3]]
    assert order("sort=uniqueness_asc") == [ids[1], ids[2], ids[0], ids[3]]
    below = client.get(f"{url}?unique_below=0.6&sort=uniqueness_asc").json()
    assert below["total"] == 2 and [i["id"] for i in below["items"]] == [ids[1], ids[2]]
    assert below["items"][0]["uniqueness"] == 0.1
    assert client.get(f"{url}?sort=nope").status_code == 422
    assert client.get(f"{url}?unique_below=2").status_code == 422


def test_images_filter_by_group_of_the_map(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["a"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(4)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).active()]
    url = "/api/projects/1/images"
    assert client.get(f"{url}?group=-1").json()["total"] == 0  # no map yet
    points = {"ids": ids[:3], "xy": [[0, 0]] * 3, "group": [0, -1, -1]}
    similarity.SimilarityStore(state.store.dir(1)).update(points=points)
    assert [i["id"] for i in client.get(f"{url}?group=-1").json()["items"]] == ids[1:3]
    assert [i["id"] for i in client.get(f"{url}?group=0").json()["items"]] == [ids[0]]
    assert client.get(f"{url}?group=-2").status_code == 422


def test_the_images_most_similar_to_one_come_nearest_first(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat"]})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(4)]
    upload(client, 1, paths)
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    no_map = client.get(f"/api/projects/1/images?similar_to={ids[0]}")
    assert no_map.status_code == 409 and no_map.json()["code"] == "similarity_map_needed"
    vectors = np.array([[1.0, 0.0], [0.0, 1.0], [0.95, 0.05], [0.6, 0.6]])
    similarity.SimilarityStore(state.store.dir(1)).save_vectors(ids, vectors, "test")
    page = client.get(f"/api/projects/1/images?similar_to={ids[0]}&similar_count=2").json()
    assert [i["id"] for i in page["items"]] == [ids[0], ids[2], ids[3]]  # the image itself, then the nearest
    assert page["total"] == 3 and page["items"][0]["distance"] == 0.0 and page["items"][1]["distance"] > 0
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "x"})
    active = client.get(f"/api/projects/1/images?similar_to={ids[0]}&similar_count=2").json()
    assert ids[2] not in [i["id"] for i in active["items"]]  # the status filter still applies
    gone = client.get("/api/projects/1/images?similar_to=nothere")
    assert gone.status_code == 404 and gone.json()["code"] == "image_not_on_map"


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


def test_each_listed_image_names_its_task(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification"})
    first = [make_image(tmp_path / "a" / f"{k}.png", seed=k, fmt="PNG") for k in range(2)]
    second = [make_image(tmp_path / "b" / f"{k}.png", seed=k + 10, fmt="PNG") for k in range(1)]
    assert upload(client, 1, first).status_code == 200
    assert upload(client, 1, second).status_code == 200
    items = client.get("/api/projects/1/images").json()["items"]
    tasks = {t["id"]: t["name"] for t in client.get("/api/projects/1/tasks").json()["tasks"]}
    assert len(items) == 3 and len(tasks) == 2
    assert all(i["task"] == {"id": i["task"]["id"], "name": tasks[i["task"]["id"]]} for i in items)
    assert {i["task"]["id"] for i in items} == set(tasks)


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
        "/api/projects", json={"name": "B", "task": "keypoints", "keypoint_skeleton": [[0, 1]]}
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


def _save_labels(state, labels):
    ids = [r.id for r in state.manifest(1).all()]
    images = {ids[0]: labels[0], ids[1]: labels[1]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["car", "dog"], images, {}))


def test_the_annotations_summary_counts_the_values_of_each_attribute(tmp_path):
    """#702: ``attribute_counts`` has the defaults counted and only the labels of the attribute's classes."""
    client, state = make_client(tmp_path)
    attributes = [
        {"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["car"]},
        {"name": "parked", "type": "bool"},
    ]
    client.post(
        "/api/projects",
        json={"name": "Cars", "task": "detection", "classes": ["car", "dog"], "attributes": attributes},
    )
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    box = [0.1, 0.1, 0.3, 0.3]
    _save_labels(
        state,
        [
            [Label("car", bbox=box, attributes={"color": "blue", "parked": True}), Label("car", bbox=box)],
            [Label("dog", bbox=box, attributes={"parked": True})],
        ],
    )
    counts = client.get("/api/projects/1/annotations").json()["attribute_counts"]
    assert counts == {"color": {"red": 1, "blue": 1}, "parked": {"true": 2, "false": 1}}


def test_a_project_without_attributes_has_empty_attribute_counts(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "Cars", "task": "detection", "classes": ["car", "dog"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    _save_labels(state, [[Label("car", bbox=[0.1, 0.1, 0.3, 0.3])], []])
    assert client.get("/api/projects/1/annotations").json()["attribute_counts"] == {}
