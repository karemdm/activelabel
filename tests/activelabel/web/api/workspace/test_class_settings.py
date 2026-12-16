"""The class settings of a project (#1391): colours, rename everywhere and the counts per class."""

from api_client import make_client, upload
from sample_images import make_image

from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task


def _project(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "classification", "classes": ["cat", "dog"]})
    upload(client, 1, [make_image(tmp_path / f"in/{i}.png", seed=i) for i in range(2)])
    ids = [r.id for r in state.manifest(1).all()]
    images = {ids[0]: [Label("cat"), Label("dog")], ids[1]: [Label("cat")]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, ["cat", "dog"], images, {}))
    return client, state, ids


def test_colours_are_validated_and_follow_the_classes(tmp_path):
    client, _, _ = _project(tmp_path)
    ok = client.patch(
        "/api/projects/1", json={"class_colors": {"cat": "cat-5", "dog": "#AABBCC", "gone": "cat-1"}}
    )
    assert ok.status_code == 200 and ok.json()["class_colors"] == {"cat": "cat-5", "dog": "#aabbcc"}
    bad = client.patch("/api/projects/1", json={"class_colors": {"cat": "red"}})
    assert bad.status_code == 400 and bad.json()["code"] == "class_color_invalid"
    reordered = client.patch("/api/projects/1", json={"classes": ["dog", "cat"]})
    assert list(reordered.json()["class_colors"]) == ["dog", "cat"]  # the colours stay with their class
    removed = client.patch(
        "/api/projects/1", json={"classes": ["dog"], "classes_action": "remove_annotations"}
    )
    assert removed.json()["class_colors"] == {"dog": "#aabbcc"}


def test_rename_changes_labels_colour_and_list_with_a_backup(tmp_path):
    client, state, ids = _project(tmp_path)
    client.patch("/api/projects/1", json={"class_colors": {"cat": "cat-3"}})
    response = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "kitten"})
    assert response.status_code == 200, response.text
    assert response.json()["classes"] == ["kitten", "dog"] and response.json()["class_colors"] == {
        "kitten": "cat-3"
    }
    found = load_annotations(state.store.dir(1))
    assert found.classes == ["kitten", "dog"]
    assert [lb.label for lb in found.images[ids[0]]] == ["kitten", "dog"] and found.images[ids[1]][
        0
    ].label == "kitten"
    assert list(state.store.dir(1).glob("annotations.*.bak.json"))


def test_rename_refuses_a_taken_unknown_or_empty_name(tmp_path):
    client, _, _ = _project(tmp_path)
    taken = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "DOG"})
    assert taken.status_code == 409 and taken.json()["code"] == "class_exists"
    unknown = client.post("/api/projects/1/classes/rename", json={"old": "bird", "new": "owl"})
    assert unknown.status_code == 404 and unknown.json()["code"] == "class_not_found"
    empty = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "  "})
    assert empty.status_code == 400 and empty.json()["code"] == "class_name_empty"
    case = client.post("/api/projects/1/classes/rename", json={"old": "cat", "new": "Cat"})
    assert case.status_code == 200 and case.json()["classes"] == ["Cat", "dog"]


def test_the_summary_counts_the_images_of_each_class(tmp_path):
    client, _, _ = _project(tmp_path)
    summary = client.get("/api/projects/1/annotations").json()
    assert summary["images_per_class"] == {"cat": 2, "dog": 1} and summary["labels_per_class"] == {
        "cat": 2,
        "dog": 1,
    }


def test_merge_moves_labels_dedupes_image_classes_and_removes_the_source(tmp_path):
    client, state, ids = _project(tmp_path)
    client.patch("/api/projects/1", json={"class_colors": {"cat": "cat-3", "dog": "cat-4"}})
    response = client.post("/api/projects/1/classes/merge", json={"source": "dog", "target": "cat"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["classes"] == ["cat"] and body["class_colors"] == {"cat": "cat-3"}
    assert body["merge"]["moved"] == 1 and body["merge"]["duplicates"] == 1 and body["merge"]["backup"]
    found = load_annotations(state.store.dir(1))
    assert found.classes == ["cat"]
    assert [lb.label for lb in found.images[ids[0]]] == ["cat"] and [
        lb.label for lb in found.images[ids[1]]
    ] == ["cat"]
    assert list(state.store.dir(1).glob("annotations.*.bak.json"))


def test_merge_keeps_every_object_and_refuses_bad_requests(tmp_path):
    client, state, ids = _project(tmp_path)
    boxes = {ids[0]: [Label("cat", bbox=[0, 0, 0.5, 0.5]), Label("dog", bbox=[0.5, 0.5, 0.2, 0.2])]}
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat", "dog"], boxes, {}))
    assert (
        client.post("/api/projects/1/classes/merge", json={"source": "dog", "target": "cat"}).status_code
        == 200
    )
    kept = load_annotations(state.store.dir(1)).images[ids[0]]
    assert [lb.label for lb in kept] == ["cat", "cat"]  # two boxes stay two boxes
    same = client.post("/api/projects/1/classes/merge", json={"source": "cat", "target": "cat"})
    assert same.status_code == 400 and same.json()["code"] == "class_merge_same"
    unknown = client.post("/api/projects/1/classes/merge", json={"source": "bird", "target": "cat"})
    assert unknown.status_code == 404 and unknown.json()["code"] == "class_not_found"
