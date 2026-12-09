"""Tests of the images endpoints (``activelabel.web.api.data.images``)."""

import time

import numpy as np
from api_client import make_client, upload
from sample_images import make_corrupt, make_image

from activelabel.curation.similarity import index as similarity
from activelabel.curation.uniqueness import scores as uniqueness
from activelabel.images.tags import load_tags, set_tags
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task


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


def test_webp_is_served_with_its_own_type(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    assert upload(client, 1, [make_image(tmp_path / "in/a.webp", fmt="WEBP")]).json()["added"] == 1
    image_id = client.get("/api/projects/1/images").json()["items"][0]["id"]
    assert client.get(f"/api/projects/1/images/{image_id}/file").headers["content-type"] == "image/webp"


def test_folder_import_off_without_root(tmp_path):
    client, _ = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    response = client.post("/api/projects/1/images/folder", json={"path": str(tmp_path)})
    assert response.status_code == 400 and "ACTIVELABEL_IMPORT_ROOT" in response.json()["detail"]
    assert response.json()["code"] == "import_path_off"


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


def test_several_issues_keep_the_images_with_any_of_them(tmp_path):
    """#865: the dark-or-bright tile asks for two flags at once."""
    client, state = setup_project(tmp_path)
    first, second = (r.id for r in state.manifest(1).all())
    state.manifest(1).update({first: {"issues": ["dark"]}, second: {"issues": ["bright"]}})
    both = client.get("/api/projects/1/images", params={"issue": "dark,bright"}).json()
    assert sorted(item["id"] for item in both["items"]) == sorted([first, second])
    assert client.get("/api/projects/1/images", params={"issue": "dark,blurry"}).json()["total"] == 1


def test_ids_only_answers_every_id_of_the_filter_at_once(tmp_path):
    """#855: "Select all" of a filter asks the ids once, with no page and no item details."""
    client, state = setup_project(tmp_path)
    first, second = (r.id for r in state.manifest(1).all())
    state.manifest(1).update({second: {"issues": ["dark"]}})
    every = client.get("/api/projects/1/images", params={"ids_only": True, "limit": 1, "sort": "name"}).json()
    assert every == {"total": 2, "ids": [r.id for r in sorted(state.manifest(1).all(), key=lambda r: r.name)]}
    dark = client.get("/api/projects/1/images", params={"ids_only": True, "issue": "dark"}).json()
    assert dark == {"total": 1, "ids": [second]}
    client.post("/api/projects/1/images/exclude", json={"ids": [first], "reason": "blurry"})
    excluded = client.get("/api/projects/1/images", params={"ids_only": True, "status": "excluded"}).json()
    assert excluded["ids"] == [first]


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


def _filtered_project(tmp_path):
    """Four detection images: a cat (tiny), a cat and a dog (large), a dog (large), nothing."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog", "bird"]})
    paths = [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(4)]
    assert upload(client, 1, paths).json()["added"] == 4
    a, b, c, d = (r.id for r in state.manifest(1).all())
    labels = {
        a: [Label("cat", bbox=[0, 0, 0.05, 0.05])],
        b: [Label("cat", bbox=[0, 0, 0.6, 0.6]), Label("dog", bbox=[0, 0, 0.7, 0.7])],
        c: [Label("dog", bbox=[0, 0, 0.8, 0.8])],
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat", "dog", "bird"], labels, {}))
    return client, (a, b, c, d)


def _ids(client, **params):
    return {i["id"] for i in client.get("/api/projects/1/images", params=params).json()["items"]}


def test_the_image_list_filters_by_annotation_class_objects_and_size(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    assert _ids(client, annotated="yes") == {a, b, c} and _ids(client, annotated="no") == {d}
    assert _ids(client, classes="dog") == {b, c}
    assert _ids(client, classes="cat,dog") == {a, b, c}  # OR inside a group
    assert _ids(client, objects_min=2) == {b} and _ids(client, objects_max=0) == {d}
    assert _ids(client, objects_min=1, objects_max=1) == {a, c}
    assert _ids(client, size="tiny") == {a} and _ids(client, size="tiny,large") == {a, b, c}
    assert _ids(client, classes="cat", size="large") == {b}  # AND between groups
    assert _ids(client) == {a, b, c, d}  # no new parameter: as before
    answer = client.get("/api/projects/1/images", params={"classes": "cat"}).json()
    assert answer["total"] == 2 and "facets" not in answer


def test_the_facets_match_a_direct_count(tmp_path):
    client, _ = _filtered_project(tmp_path)
    url = "/api/projects/1/images"
    found = client.get(url, params={"classes": "cat", "facets": 1}).json()["facets"]
    assert found["classes"] == {"cat": 2, "dog": 2, "bird": 0}
    for name, count in found["classes"].items():
        assert client.get(url, params={"classes": name}).json()["total"] == count
    for key, count in found["size"].items():  # among the images with a cat
        assert client.get(url, params={"classes": "cat", "size": key}).json()["total"] == count
    assert found["annotated"] == {"yes": 2, "no": 0}


def _order(client, sort, field="id"):
    return [i[field] for i in client.get("/api/projects/1/images", params={"sort": sort}).json()["items"]]


def test_the_image_list_sorts_by_name_added_and_objects(tmp_path):
    client, (a, b, c, d) = _filtered_project(tmp_path)
    by_objects = _order(client, "objects")
    assert by_objects[0] == b and by_objects[-1] == d
    names = _order(client, "name", "name")
    assert names == sorted(names, key=str.casefold)
    assert set(_order(client, "added")) == {a, b, c, d}


def test_a_bad_image_filter_is_a_coded_400(tmp_path):
    client, _ = _filtered_project(tmp_path)
    for params, code in (
        ({"annotated": "maybe"}, "image_filter_annotated"),
        ({"size": "huge"}, "image_filter_size"),
        ({"objects_min": 3, "objects_max": 1}, "image_filter_range"),
    ):
        answer = client.get("/api/projects/1/images", params=params)
        assert answer.status_code == 400 and answer.json()["code"] == code
