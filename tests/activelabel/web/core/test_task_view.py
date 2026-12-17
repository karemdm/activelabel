"""Tests of the task as the interface shows it (``activelabel.web.core.task_view``)."""

from api_client import make_client, upload
from sample_images import make_image

from activelabel.web.core.task_view import task_for_ui
from activelabel.workspace.tasks_store import TaskStore


def test_a_task_shows_its_image_count(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    task = TaskStore(state.store.dir(1)).load()[0]
    shown = task_for_ui(state, 1, task)
    assert shown["id"] == task.id and shown["images"] == 2
