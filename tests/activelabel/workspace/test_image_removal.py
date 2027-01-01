import numpy as np
from api_client import make_client, upload
from sample_images import make_image

from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.labels import flags, history, marks, notes
from activelabel.labels.in_progress import load_in_progress, write_in_progress
from activelabel.labels.model import Label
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


def test_delete_images_takes_them_out_of_the_saved_map(tmp_path):
    """The map file keeps no point, pair or typical image of a deleted image (#1828)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(3)])
    a, b, c = state.manifest(1).ids()
    project_dir = state.store.dir(1)
    store = SimilarityStore(project_dir)
    store.update(
        status="done",
        points={"ids": [a, b, c], "xy": [[0, 0], [1, 1], [0.5, 0.5]], "group": [0, 0, 1]},
        groups=[{"group": 0, "size": 2, "typical": a}, {"group": 1, "size": 1, "typical": c}],
        near_pairs=[[a, b, 0.01], [b, c, 0.02]],
        unreadable=[],
        points_version="v1",
    )
    image_removal.delete_images(project_dir, state.manifest(1), [a])
    saved = store.read()
    assert saved["points"] == {"ids": [b, c], "xy": [[1, 1], [0.5, 0.5]], "group": [0, 1]}
    assert saved["groups"] == [{"group": 0, "size": 1, "typical": b}, {"group": 1, "size": 1, "typical": c}]
    assert saved["near_pairs"] == [[b, c, 0.02]]
    assert saved["points_version"] == "v1:kept2"
    assert a not in (project_dir / "similarity.json").read_text(encoding="utf-8")


def test_deleting_for_good_clears_the_flag_notes_checks_and_history_of_the_image(tmp_path):
    """The id is the hash of the file: nothing may be left to come back on a new import (#4375)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    gone, kept = state.manifest(1).ids()
    project_dir = state.store.dir(1)
    labels = {i: [Label("car", bbox=[0.1, 0.1, 0.4, 0.4])] for i in (gone, kept)}
    flags.flag(project_dir, [gone, kept], "look again")
    marks.check(project_dir, [gone, kept], labels)
    notes.add_note(project_dir, gone, "blurred")
    kept_note = notes.add_note(project_dir, kept, "dark")
    history.record_changes(project_dir, {i: ([], labels[i]) for i in (gone, kept)}, "correct")
    image_removal.delete_images(project_dir, state.manifest(1), [gone])
    assert list(flags.load_flags(project_dir)) == [kept]
    assert list(marks.load_checks(project_dir)) == [kept]
    assert notes.image_notes(project_dir, gone) == []
    assert notes.image_notes(project_dir, kept) == [kept_note]
    assert list(history.load_history(project_dir)) == [kept]
    assert notes.add_note(project_dir, kept, "next")["id"] == kept_note["id"] + 1  # never an id twice


def test_deleting_the_last_marked_image_removes_the_files_of_marks(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / "in/0.png", seed=0)])
    (image_id,) = state.manifest(1).ids()
    project_dir = state.store.dir(1)
    flags.flag(project_dir, [image_id], "")
    image_removal.delete_images(project_dir, state.manifest(1), [image_id])
    assert not marks.marks_path(project_dir).exists()
    assert flags.load_flags(project_dir) == {}


def test_deleting_for_good_takes_the_image_out_of_the_images_in_progress(tmp_path):
    """A re-imported file must not come back as "in progress" (#4444)."""
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection"})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    gone, kept = state.manifest(1).ids()
    project_dir = state.store.dir(1)
    for image_id in (gone, kept):
        write_in_progress(project_dir, load_in_progress(project_dir), image_id, True)
    image_removal.delete_images(project_dir, state.manifest(1), [gone])
    assert load_in_progress(project_dir) == {kept}
