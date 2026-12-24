import threading
from functools import partial

import pytest
from api_client import make_client, upload
from sample_images import make_image

from activelabel.workspace.projects import clean_classes
from activelabel.workspace.tasks_store import TaskStore


def make_projects(tmp_path, count=2):
    client, state = make_client(tmp_path)
    for n in range(count):
        assert client.post("/api/projects", json={"name": f"P{n}", "task": "detection"}).status_code == 200
    return client, state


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


def test_control_characters_and_huge_job_sizes_are_refused(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    bad = client.post("/api/projects", json={"name": "a\x00b", "task": "detection"})
    assert bad.status_code == 400 and "control characters" in bad.json()["detail"]
    assert (
        client.post(
            "/api/projects", json={"name": "ok", "description": "x\x07", "task": "detection"}
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/api/projects", json={"name": "ok", "description": "l1\nl2", "task": "detection"}
        ).status_code
        == 200
    )
    assert client.post("/api/projects", json={"name": "x" * 101, "task": "detection"}).status_code == 400
    path = tmp_path / "a.png"
    make_image(path)
    files = [("files", ("a.png", path.read_bytes()))]
    assert client.post("/api/projects/1/tasks", files=files, data={"name": "t\x00"}).status_code == 400
    assert (
        client.post("/api/projects/1/tasks", files=files, data={"job_size": "999999999999"}).status_code
        == 400
    )
    assert client.post("/api/projects/1/tasks", files=files, data={"job_size": "10"}).status_code == 200
    assert upload(client, 1, [path]).status_code == 200


def test_clean_classes_keeps_first_spelling_and_order():
    assert clean_classes([" Cat", "cat", "", "Dog", "DOG", "bird"]) == ["Cat", "Dog", "bird"]
    many = [f"c{i}" for i in range(20000)]
    assert clean_classes(many + many) == many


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


def test_an_upload_that_adds_nothing_leaves_no_empty_task(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)
    files = [("files", ("a.png", path.read_bytes()))]
    assert client.post("/api/projects/1/tasks", files=files).status_code == 200  # task 1, open
    again = client.post("/api/projects/1/tasks", files=files)  # a duplicate: nothing added
    assert again.status_code == 200 and again.json()["task"]["images"] == 0
    closed = client.patch(f"/api/projects/1/tasks/{again.json()['task']['id']}", json={"open": False})
    assert closed.status_code == 200 and closed.json()["removed"] is True
    assert [t["images"] for t in client.get("/api/projects/1/tasks").json()["tasks"]] == [1]
    assert upload(client, 1, [path]).json().get("task") is None  # POST /images makes none either


def test_reopening_a_closed_task_is_a_conflict_and_checks_come_before_settings(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)
    assert (
        client.post("/api/projects/1/tasks", files=[("files", ("a.png", path.read_bytes()))]).status_code
        == 200
    )
    client.patch("/api/projects/1/tasks/1", json={"open": False})
    assert client.patch("/api/projects/1/tasks/1", json={"open": True}).status_code == 409
    # nothing is configured: a wrong direction or scope is still reported as such
    wrong = client.post("/api/projects/1/sync/cvat", json={"direction": "sideways"})
    assert wrong.status_code == 400 and "direction" in wrong.json()["detail"]
    wrong = client.post("/api/projects/1/annotate", json={"tool": "fiftyone", "scope": "nope"})
    assert wrong.status_code == 400 and "scope" in wrong.json()["detail"]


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


def _new_task(client, path, name, seed):
    """Upload a new image (made from ``seed``) as the task ``name``."""
    make_image(path, seed=seed)
    return client.post(
        "/api/projects/1/tasks", files=[("files", ("a.png", path.read_bytes()))], data={"name": name}
    )


def test_task_names_are_unique_per_project_ignoring_case(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    path = tmp_path / "a.png"
    make_image(path)

    new_task = partial(_new_task, client, path)
    assert new_task("T A", 1).status_code == 200
    dup = new_task("t a", 2)
    assert dup.status_code == 400 and dup.json()["code"] == "task_name_taken"
    assert dup.json()["params"] == {"name": "T A"}
    assert len(client.get("/api/projects/1/images").json()["items"]) == 1  # nothing stored by the refused one
    assert new_task("T B", 3).status_code == 200
    renamed = client.patch("/api/projects/1/tasks/2", json={"name": "T a"})
    assert renamed.status_code == 400 and renamed.json()["code"] == "task_name_taken"
    assert client.patch("/api/projects/1/tasks/2", json={"name": "t b"}).status_code == 200  # its own name


def test_errors_carry_codes_next_to_the_english_detail(tmp_path):
    client, _ = make_projects(tmp_path, 1)
    taken = client.post("/api/projects", json={"name": "p0", "task": "detection"}).json()
    assert taken["detail"] == "A project named 'P0' already exists." and taken["code"] == "project_name_taken"
    missing = client.get("/api/projects/99").json()
    assert missing["code"] == "project_not_found" and "detail" in missing
    delete = client.post("/api/projects/1/images/delete", json={"ids": []})
    assert delete.json()["code"] == "confirm_required"
    gone = client.get("/api/jobs/nope").json()
    assert gone["code"] == "activity_not_found"


def test_task_and_classes_wait_for_a_run_or_pre_annotation_but_a_rename_does_not(tmp_path):
    client, state = make_projects(tmp_path, 1)
    state.runner.has_active = lambda project_id: True  # a pre-annotation is running
    state.scheduler.snapshot = lambda project_id=None: {"items": [{"kind": "similarity", "project_id": 1}]}  # type: ignore[method-assign]
    task = client.patch("/api/projects/1", json={"task": "classification"})
    assert task.status_code == 409 and task.json()["code"] == "busy_training"
    assert task.json()["params"] == {"job": "similarity", "project": state.store.get(1).name}
    classes = client.patch("/api/projects/1", json={"classes": ["cat"]})
    assert classes.status_code == 409 and classes.json()["code"] == "busy_training"
    assert (
        client.patch("/api/projects/1", json={"classes": [], "task": "detection"}).status_code == 200
    )  # no change
    assert client.patch("/api/projects/1", json={"name": "Renamed"}).status_code == 200
    state.runner.has_active = lambda project_id: False
    assert client.patch("/api/projects/1", json={"classes": ["cat"]}).status_code == 200
