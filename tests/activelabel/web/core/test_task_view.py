"""Tests of the task as the interface shows it (``activelabel.web.core.task_view``)."""

import os
import time

from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.core.task_view import task_for_ui, task_sets
from activelabel.workspace.tasks_store import TaskStore


def test_a_task_shows_its_image_count(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    task = TaskStore(state.store.dir(1)).load()[0]
    shown = task_for_ui(state, 1, task)
    assert shown["id"] == task.id and shown["images"] == 2


def test_a_task_and_its_jobs_count_the_images_that_wait_for_review(tmp_path):
    """#1807: the tab links to the review of a task or job only when something waits there."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)])
    ids = [item["id"] for item in client.get("/api/projects/1/images").json()["items"]]
    url = f"/api/projects/1/images/{ids[0]}/labels"
    guess = {"label": "cat", "bbox": [0.1, 0.1, 0.3, 0.3], "score": 0.7, "model": "m1"}
    card = state.store.dir(1) / "models" / "m1" / "model.json"  # a label names a saved model (#3859)
    card.parent.mkdir(parents=True)
    card.write_text("{}", encoding="utf-8")
    revision = client.get(url).json()["revision"]
    assert client.put(url, json={"labels": [guess], "revision": revision}).status_code == 200
    task = TaskStore(state.store.dir(1)).load()[0]
    shown = task_for_ui(state, 1, task)
    assert shown["waiting"] == 1 and sum(j["waiting"] for j in shown["jobs"]) == 1
    assert client.get("/api/projects/1/tasks").json()["tasks"][0]["waiting"] == 1


def test_the_sets_of_a_project_are_kept_until_its_images_or_labels_change(tmp_path):
    """#1959: every page of tasks and jobs reuses the sets; a saved label is counted at once."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    project_dir = state.store.dir(1)
    _settle(project_dir)
    kept = task_sets(state, 1)
    assert task_sets(state, 1) is kept and len(kept[0]) == 2 and not kept[1]
    image = sorted(kept[0])[0]
    url = f"/api/projects/1/images/{image}/labels"
    labels = [{"label": "cat", "bbox": [0.1, 0.1, 0.3, 0.3]}]
    revision = client.get(url).json()["revision"]
    assert client.put(url, json={"labels": labels, "revision": revision}).status_code == 200
    assert task_sets(state, 1)[1] == {image}  # just saved: made again
    _settle(project_dir)
    assert task_sets(state, 1) is task_sets(state, 1)


def _settle(project_dir):
    """Date the files of a project a minute back (the cache keeps only files that settled)."""
    then = time.time() - 60
    for path in project_dir.glob("*.json"):
        os.utime(path, (then, then))
