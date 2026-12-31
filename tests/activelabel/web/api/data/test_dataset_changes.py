"""The images that changed after a dataset version was made (#4134)."""

from types import SimpleNamespace

from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, load_annotations, revision, save_annotations
from activelabel.labels.tasks import Task

BASE = "/api/projects/1/datasets"


def _setup(tmp_path, n=12):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a", "b"]})
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(n)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    images = {i: [Label("a" if k % 3 else "b", bbox=[0, 0, 0.5, 0.5])] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["a", "b"], images, {}))
    return client, state, ids


def _edit(state, change):
    annotations = load_annotations(state.store.dir(1))
    change(annotations.images)
    save_annotations(state.store.dir(1), annotations)


def test_a_fresh_version_lists_no_image(tmp_path):
    client, _, _ = _setup(tmp_path)
    client.post(BASE, json={})
    body = client.get(f"{BASE}/1/changes").json()
    assert body["count"] == 0 and body["images"] == [] and set(body["kinds"].values()) == {0}


def test_each_changed_image_is_listed_with_how_it_changed(tmp_path):
    client, state, ids = _setup(tmp_path)
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[5]], "reason": "manual"})
    client.post(BASE, json={})
    client.post("/api/projects/1/images/restore", json={"ids": [ids[5]]})
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "manual"})
    _edit(state, lambda images: images.__setitem__(ids[0], [Label("b", bbox=[0, 0, 1, 1])]))
    _edit(state, lambda images: images.pop(ids[1]))
    body = client.get(f"{BASE}/1/changes").json()
    kinds = {row["id"]: row["kind"] for row in body["images"]}
    assert kinds == {ids[0]: "changed_images", ids[1]: "removed", ids[2]: "excluded", ids[5]: "restored"}
    assert body["count"] == 4
    assert body["kinds"] == {
        "changed_images": 1,
        "added": 0,
        "removed": 1,
        "excluded": 1,
        "restored": 1,
        "outside": 0,
    }
    assert [row["kind"] for row in body["images"]] == ["changed_images", "removed", "excluded", "restored"]
    first = body["images"][0]
    assert first["name"] == "0.png"
    labels = load_annotations(state.store.dir(1)).images
    assert first["revision"] == revision(labels[ids[0]])
    stale = client.get(f"{BASE}/1").json()["stale"]
    assert sum(stale.values()) == body["count"], "the list is the images behind the counts"


def test_an_image_whose_labels_changed_shows_its_classes_in_the_version_and_now(tmp_path):
    client, state, ids = _setup(tmp_path)
    client.post(BASE, json={})
    suggestion = Label("b", bbox=[0, 0, 0.2, 0.2], score=0.9, model="m1")
    two = [Label("a", bbox=[0, 0, 1, 1]), Label("b", bbox=[0, 0, 0.3, 0.3]), Label("a", bbox=[0.1, 0, 1, 1])]
    _edit(state, lambda images: images.__setitem__(ids[0], [*two, suggestion]))
    _edit(state, lambda images: images.pop(ids[1]))
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "manual"})
    rows = {row["id"]: row for row in client.get(f"{BASE}/1/changes").json()["images"]}
    assert rows[ids[0]]["version"] == [{"label": "b", "count": 1}]
    assert rows[ids[0]]["now"] == [{"label": "a", "count": 2}, {"label": "b", "count": 1}], (
        "suggestions left out"
    )
    assert (rows[ids[1]]["version"], rows[ids[1]]["now"]) == ([{"label": "a", "count": 1}], [])
    assert "version" not in rows[ids[2]] and "now" not in rows[ids[2]], "only a change of labels is compared"


def test_an_unknown_version_is_not_found(tmp_path):
    client, _, _ = _setup(tmp_path, n=3)
    assert client.get(f"{BASE}/9/changes").status_code == 404


def test_revert_puts_the_listed_images_back_and_the_undo_takes_it_back(tmp_path):
    client, state, ids = _setup(tmp_path)
    client.post(BASE, json={})
    before = load_annotations(state.store.dir(1)).images[ids[0]]
    _edit(state, lambda images: images.__setitem__(ids[0], [Label("b", bbox=[0, 0, 1, 1])]))
    client.post("/api/projects/1/images/exclude", json={"ids": [ids[2]], "reason": "manual"})
    listed = client.get(f"{BASE}/1/changes").json()["images"]
    revisions = {row["id"]: row["revision"] for row in listed}
    answer = client.post(f"{BASE}/1/revert", json={"ids": list(revisions), "revisions": revisions})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert (body["labels"], body["restored"], body["excluded"], body["unchanged"]) == (1, 1, 0, 0)
    assert client.get(f"{BASE}/1/changes").json()["count"] == 0, "the warning goes away"
    assert load_annotations(state.store.dir(1)).images[ids[0]] == before
    undone = client.post(f"{BASE}/revert/undo", json={"token": body["undo"]})
    assert undone.json() == {"undone": 2, "kept": 0}
    assert client.get(f"{BASE}/1/changes").json()["count"] == 2
    again = client.post(f"{BASE}/revert/undo", json={"token": body["undo"]})
    assert again.status_code == 404 and again.json()["code"] == "undo_not_found"


def test_revert_refuses_an_image_edited_since_it_was_listed(tmp_path):
    client, state, ids = _setup(tmp_path)
    client.post(BASE, json={})
    _edit(state, lambda images: images.__setitem__(ids[0], [Label("b", bbox=[0, 0, 1, 1])]))
    row = client.get(f"{BASE}/1/changes").json()["images"][0]
    _edit(state, lambda images: images.__setitem__(ids[0], [Label("a", bbox=[0, 0, 0.9, 0.9])]))
    answer = client.post(
        f"{BASE}/1/revert", json={"ids": [row["id"]], "revisions": {row["id"]: row["revision"]}}
    )
    assert answer.status_code == 409 and answer.json()["code"] == "revert_conflicts"
    assert load_annotations(state.store.dir(1)).images[ids[0]][0].label == "a"


def test_revert_waits_for_a_job_that_rewrites_the_labels(tmp_path, monkeypatch):
    client, state, ids = _setup(tmp_path, n=3)
    client.post(BASE, json={})
    busy = SimpleNamespace(kind="sync_apply")
    monkeypatch.setattr(state.jobs, "active", lambda project_id: [busy])
    answer = client.post(f"{BASE}/1/revert", json={"ids": [ids[0]]})
    assert answer.status_code == 409 and answer.json()["code"] == "busy_labels"
    assert client.post(f"{BASE}/1/revert", json={"ids": []}).status_code == 422
