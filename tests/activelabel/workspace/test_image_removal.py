from api_client import make_client, upload
from sample_images import make_image

from activelabel.workspace import image_removal
from activelabel.workspace.tasks_store import TaskStore


def test_delete_images_removes_the_images_and_their_place_in_a_task(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    ids = state.manifest(1).ids()
    project_dir = state.store.dir(1)
    assert image_removal.delete_images(project_dir, state.manifest(1), [ids[0], "not-mine"]) == 1
    assert state.manifest(1).ids() == [ids[1]]
    assert all(ids[0] not in t.images for t in TaskStore(project_dir).load())
