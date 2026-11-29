import json

import pytest

from activelabel.errors import CodedError
from activelabel.projects import ProjectNotFound, ProjectStore, check_class_spelling, clean_classes
from activelabel.tasks import Task


def test_ids_are_sequential_and_never_reused(tmp_path):
    store = ProjectStore(tmp_path)
    first = store.create("Cats", "first", "detection", ["cat"])
    second = store.create("Dogs", "", Task.CLASSIFICATION)
    assert (first.id, second.id) == (1, 2)
    store.delete(second.id)
    assert store.create("Birds", "", "segmentation").id == 3
    assert [p.id for p in store.list()] == [3, 1]


def test_name_is_required_and_unique(tmp_path):
    store = ProjectStore(tmp_path)
    store.create("Cats", "", "detection")
    with pytest.raises(ValueError, match="already exists"):
        store.create(" cats ", "", "detection")
    with pytest.raises(ValueError, match="name"):
        store.create("  ", "", "detection")
    with pytest.raises(ValueError):
        store.create("Other", "", "not-a-task")


def test_update_and_delete(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("Cats", "", "detection", ["cat"])
    changed = store.update(project.id, task="segmentation", classes=["cat", "dog", "Cat"], description="x")
    assert changed.task is Task.SEGMENTATION
    assert changed.classes == ["cat", "dog"]
    assert store.get(project.id).description == "x"
    with pytest.raises(ValueError, match="cannot be changed"):
        store.update(project.id, id=9)
    store.delete(project.id)
    with pytest.raises(ProjectNotFound):
        store.get(project.id)


def test_class_spelling_refuses_a_comma_and_the_background_names():
    check_class_spelling(["cat", "dog"])
    for names, code in (
        (["a,b"], "class_name_has_comma"),
        (["__background__"], "class_name_reserved"),
        ([" Background "], "class_name_reserved"),
    ):
        with pytest.raises(CodedError) as err:
            check_class_spelling(names)
        assert err.value.code == code
    check_class_spelling(["background", "cat"], existing=["Background"])  # already in the project: left alone


def test_clean_classes():
    assert clean_classes([" a ", "", "b", "A"]) == ["a", "b"]


def test_a_project_made_before_the_keypoint_schema_still_opens(tmp_path):
    """An old project.json (no keypoint fields) reads with no names, undefined pairs, no skeleton (#315)."""
    store = ProjectStore(tmp_path)
    project = store.create("Poses", "", "keypoints")
    path = store.dir(project.id) / "project.json"
    old = {k: v for k, v in json.loads(path.read_text()).items() if not k.startswith("keypoint_")}
    path.write_text(json.dumps(old))
    again = store.get(project.id)
    assert (again.keypoint_names, again.keypoint_flip_pairs, again.keypoint_skeleton) == ([], None, [])
    assert again.keypoint_schema() == {"names": [], "flip_pairs": None, "skeleton": []}
    assert store.update(project.id, description="x").keypoint_flip_pairs is None


def test_keypoint_schema_is_stored_and_changed(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create(
        "Poses", "", "keypoints", [], ["nose", "l_eye", "r_eye"], [[1, 2]], [[0, 1], [0, 2]]
    )
    again = store.get(project.id)
    assert again.keypoint_names == ["nose", "l_eye", "r_eye"]
    assert again.keypoint_flip_pairs == [[1, 2]] and again.keypoint_skeleton == [[0, 1], [0, 2]]
    store.update(project.id, keypoint_flip_pairs=None)  # not defined again
    assert store.get(project.id).keypoint_flip_pairs is None
    store.update(project.id, keypoint_flip_pairs=[])  # defined: no point has a twin
    assert store.get(project.id).keypoint_flip_pairs == []
    store.update(
        project.id, keypoint_names=["a", "b", "c", "d"]
    )  # the lines and pairs that stay are rechecked
    assert store.get(project.id).keypoint_skeleton == [[0, 1], [0, 2]]
    store.update(project.id, keypoint_names=[], keypoint_flip_pairs=None, keypoint_skeleton=[])
    assert store.get(project.id).keypoint_names == []


def test_a_keypoint_schema_that_does_not_fit_is_refused_and_nothing_changes(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("Poses", "", "keypoints", [], ["a", "b", "c"], [[0, 1]], [[0, 2]])
    with pytest.raises(CodedError) as info:
        store.update(project.id, keypoint_names=["a", "b"])  # the line 0-2 names a point that is gone
    assert info.value.code == "keypoint_skeleton_invalid"
    with pytest.raises(CodedError) as info:
        store.update(project.id, keypoint_names=["a", "A", "c"])
    assert info.value.code == "keypoint_name_repeated"
    with pytest.raises(CodedError):
        store.create("Other", "", "keypoints", [], ["a"], [[0, 1]])
    assert store.get(project.id).keypoint_names == ["a", "b", "c"]
    assert [p.name for p in store.list()] == ["Poses"]
