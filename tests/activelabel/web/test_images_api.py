"""Tests of the images endpoints (``activelabel.web.images_api``)."""

import time

import numpy as np
from api_client import make_client, upload
from sample_images import make_corrupt, make_image

from activelabel.curation import similarity, uniqueness
from activelabel.images.tags import load_tags, set_tags
from activelabel.labels import AnnotationSet, Label, save_annotations
from activelabel.tasks import Task


def wait_job(client, project_id, job_id, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        job = next(j for j in client.get(f"/api/projects/{project_id}/jobs").json() if j["id"] == job_id)
        if job["status"] in ("done", "failed", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def setup_project(tmp_path, task="detection"):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": task})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)]
    assert upload(client, 1, paths).json()["added"] == 2
    return client, state


def test_missing_original_file_is_404_on_file_and_thumb(tmp_path):
    client, state = setup_project(tmp_path)
    manifest = state.manifest(1)
    record = manifest.all()[0]
    manifest.file_path(record).unlink()
    for route in ("file", "thumb"):
        r = client.get(f"/api/projects/1/images/{record.id}/{route}")
        assert r.status_code == 404
        assert r.json()["code"] == "image_file_missing" and r.json()["params"] == {"name": record.name}


def test_unreadable_original_file_is_422_on_thumb(tmp_path):
    client, state = setup_project(tmp_path)
    manifest = state.manifest(1)
    record = manifest.all()[0]
    manifest.file_path(record).write_bytes(b"not an image")
    r = client.get(f"/api/projects/1/images/{record.id}/thumb")
    assert r.status_code == 422 and r.json()["code"] == "image_file_unreadable"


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


def test_issue_any_lists_every_flagged_image_whatever_the_count(tmp_path):
    client, state = setup_project(tmp_path)
    first = state.manifest(1).all()[0]
    state.manifest(1).update({first.id: {"issues": ["blurry", "dark"]}})
    page = client.get("/api/projects/1/images", params={"issue": "any"}).json()
    assert [item["id"] for item in page["items"]] == [first.id]
    assert page["total"] == 1


def test_a_classification_image_item_names_its_classes(tmp_path):
    client, state = setup_project(tmp_path, task="classification")
    first, second = (r.id for r in state.manifest(1).all())
    labels = {first: [Label("cat"), Label("dog")], second: []}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], labels, {}))
    items = {i["id"]: i for i in client.get("/api/projects/1/images").json()["items"]}
    assert items[first]["classes"] == ["cat", "dog"]
    assert items[second]["classes"] == []


def test_a_detection_image_item_has_no_class_list(tmp_path):
    client, state = setup_project(tmp_path)
    first = state.manifest(1).all()[0].id
    labels = {first: [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat"], labels, {}))
    assert "classes" not in client.get("/api/projects/1/images").json()["items"][0]
