import numpy as np
from api_client import make_client, upload
from sample_images import make_image

from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import SimilarityStore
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


def test_delete_images_removes_their_vectors_from_the_map_file(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)])
    ids = state.manifest(1).ids()
    project_dir = state.store.dir(1)
    store = SimilarityStore(project_dir)
    store.save_vectors([*ids, "ghost"], np.eye(4, dtype=np.float32), "fake")
    image_removal.delete_images(project_dir, state.manifest(1), [ids[0]])
    with np.load(project_dir / "similarity.npz") as data:  # on disk: the deleted image's row is gone
        assert [str(x) for x in data["ids"]] == [ids[1], ids[2], "ghost"]
        assert data["vectors"].shape == (3, 4) and str(data["backbone"]) == "fake"


def test_an_image_id_that_is_a_path_never_removes_a_file_elsewhere(tmp_path):
    """Thumbnails are named by id: an id with ``..`` must not reach another .jpg (#1657)."""
    project_dir = tmp_path / "p"
    manifest = Manifest(project_dir)
    bad = "..\\..\\victim"
    manifest.add([ImageRecord(bad, "a.jpg", "images/a.jpg", 1, 1, 1, "2026-01-01T00:00:00+00:00")])
    victim = tmp_path / "victim.jpg"
    victim.write_bytes(b"x")
    (project_dir / "thumbs").mkdir()
    assert image_removal.delete_images(project_dir, manifest, [bad]) == 1
    assert victim.exists()
