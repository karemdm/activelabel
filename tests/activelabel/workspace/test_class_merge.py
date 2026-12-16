"""Merging a class into another: labels of every type, one image class per image, models left alone."""

from api_client import make_client

from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.workspace.class_merge import merge_project_classes


def _project(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["cat", "dog", "bird"]})
    return state


def test_merge_moves_every_label_type_and_keeps_objects(tmp_path):
    state = _project(tmp_path)
    images = {
        "a": [
            Label("dog", bbox=[0, 0, 1, 1]),
            Label("cat", bbox=[0, 0, 1, 1]),
            Label("dog", polygons=[[(0, 0), (1, 0), (1, 1)]]),
            Label("dog", keypoints=[(0.1, 0.1, 2)]),
        ]
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.DETECTION, ["cat", "dog", "bird"], images, {}))
    result = merge_project_classes(state.store, 1, "dog", "cat")
    assert result["moved"] == 3 and result["duplicates"] == 0 and result["backup"]
    found = load_annotations(state.store.dir(1))
    assert [lb.label for lb in found.images["a"]] == ["cat"] * 4 and found.classes == ["cat", "bird"]
    assert state.store.get(1).classes == ["cat", "bird"]


def test_merge_keeps_one_image_class_per_image(tmp_path):
    state = _project(tmp_path)
    images = {"a": [Label("cat"), Label("dog")], "b": [Label("dog")], "c": [Label("dog"), Label("bird")]}
    names = ["cat", "dog", "bird"]
    save_annotations(state.store.dir(1), AnnotationSet(Task.CLASSIFICATION, names, images, {}))
    result = merge_project_classes(state.store, 1, "dog", "cat")
    assert result["moved"] == 3 and result["duplicates"] == 1
    found = load_annotations(state.store.dir(1))
    assert [lb.label for lb in found.images["a"]] == ["cat"]
    assert [lb.label for lb in found.images["c"]] == ["cat", "bird"]
