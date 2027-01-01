import json

import pytest

from activelabel.core.errors import CodedError
from activelabel.labels.tasks import Task
from activelabel.workspace import projects as projects_module
from activelabel.workspace.projects import (
    Project,
    ProjectNotFound,
    ProjectStore,
    check_class_spelling,
    check_new_project_needs,
    check_segmentation_mode,
    clean_classes,
    label_code,
    label_word,
)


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


def _rmtree_leaves_files(path, ignore_errors=False):
    assert ignore_errors  # a file in use must not fail the deletion


def test_delete_succeeds_when_the_folder_cannot_be_fully_removed(tmp_path, monkeypatch):
    store = ProjectStore(tmp_path)
    project = store.create("Cats", "", "detection")
    (store.dir(project.id) / "images").mkdir()
    (store.dir(project.id) / "images" / "a.jpg").write_bytes(b"x")
    monkeypatch.setattr("activelabel.workspace.projects.shutil.rmtree", _rmtree_leaves_files)
    store.delete(project.id)
    assert store.list() == [] and not store.dir(project.id).exists()
    (leftover,) = tmp_path.glob(".trash-*")
    monkeypatch.undo()
    store.purge_trash()
    assert not leftover.exists()
    store.purge_trash()  # nothing to purge is fine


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


def test_a_regression_project_calls_its_labels_targets_in_the_errors():
    assert (label_word("regression"), label_word("detection"), label_word(None)) == (
        "target",
        "class",
        "class",
    )
    assert label_code("too_many_classes", "regression") == "too_many_targets"
    assert label_code("class_name_has_comma", Task.REGRESSION) == "target_name_has_comma"
    assert label_code("class_name_has_comma", "detection") == "class_name_has_comma"
    check_class_spelling(["background"], task="regression")  # a target has no background class to protect
    with pytest.raises(CodedError) as err:
        check_class_spelling(["a,b"], task="regression")
    assert err.value.code == "target_name_has_comma" and "target" in str(err.value)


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


def test_attributes_are_checked_stored_and_given_as_specs(tmp_path):
    """#702: the attributes of a project come back as stored (checked, with their defaults)."""
    store = ProjectStore(tmp_path)
    project = store.create("Cars", "", "detection", ["car"])
    assert project.attributes == [] and project.attribute_specs() == []
    given = [{"name": "color", "type": "choice", "options": [" red ", "blue"], "classes": ["car"]}]
    made = store.create("Cars 2", "", "detection", ["car"], attributes=given)
    assert made.attributes == [
        {
            "name": "color",
            "type": "choice",
            "options": ["red", "blue"],
            "default": "red",
            "classes": ["car"],
            "mutable": True,
        }
    ]
    assert store.get(made.id).attributes == made.attributes
    (spec,) = store.get(made.id).attribute_specs()
    assert (spec.name, spec.type, spec.default, spec.options) == ("color", "choice", "red", ["red", "blue"])
    changed = store.update(project.id, attributes=[{"name": "ok", "type": "bool", "default": "true"}])
    assert [(a["name"], a["default"]) for a in store.get(changed.id).attributes] == [("ok", True)]
    assert (
        store.update(project.id, description="x").attributes == changed.attributes
    )  # other updates keep them
    assert store.update(project.id, attributes=[]).attributes == []


def test_attributes_that_do_not_fit_are_refused_and_nothing_changes(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("Cars", "", "detection", [], attributes=[{"name": "a", "type": "text"}])
    with pytest.raises(CodedError) as info:
        store.update(project.id, attributes=[{"name": "a", "type": "text"}, {"name": "A", "type": "bool"}])
    assert info.value.code == "attribute_name_repeated"
    with pytest.raises(CodedError) as info:
        store.update(project.id, description="changed", attributes=[{"name": "id", "type": "text"}])
    assert info.value.code == "attribute_name_reserved"
    with pytest.raises(CodedError) as info:
        store.create("Other", "", "detection", [], attributes=[{"name": "c", "type": "choice"}])
    assert info.value.code == "attribute_options_missing"
    assert [a["name"] for a in store.get(project.id).attributes] == ["a"]
    assert store.get(project.id).description == ""
    assert [p.name for p in store.list()] == ["Cars"]


def test_a_project_made_before_the_attributes_still_opens(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("Cars", "", "detection", [], attributes=[{"name": "a", "type": "text"}])
    path = store.dir(project.id) / "project.json"
    old = {k: v for k, v in json.loads(path.read_text()).items() if k != "attributes"}
    path.write_text(json.dumps(old))
    again = store.get(project.id)
    assert again.attributes == [] and again.attribute_specs() == []
    assert store.update(project.id, description="x").attributes == []


def test_the_keypoint_count_is_the_number_of_named_points(tmp_path):
    store = ProjectStore(tmp_path)
    pose = store.create("Pose", "", Task.KEYPOINTS, ["a"])
    assert pose.keypoint_count() is None
    assert store.update(pose.id, keypoint_names=["n", "l", "r"]).keypoint_count() == 3
    assert store.create("Boxes", "", Task.DETECTION, ["a"]).keypoint_count() is None


def test_segmentation_mode_is_stored_for_segmentation_only(tmp_path):
    store = ProjectStore(tmp_path)
    assert store.create("A", "", "segmentation").segmentation_mode == "instance"
    assert store.create("B", "", "segmentation", segmentation_mode="semantic").segmentation_mode == "semantic"
    assert store.create("C", "", "detection").segmentation_mode is None
    assert (
        store.get(2).segmentation_mode == "semantic"
        and store.get(2).effective_segmentation_mode() == "semantic"
    )
    assert store.get(3).effective_segmentation_mode() is None


def test_4072_the_batches_teach_only_once_the_project_says_so(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("A", "", "detection", ["a"])
    assert project.batch_teaches is False
    assert store.update(project.id, batch_teaches=True).batch_teaches is True
    assert store.get(project.id).batch_teaches is True and store.get(project.id).name == "A"
    assert (
        Project.from_dict({"id": 1, "name": "A", "description": "", "task": "detection"}).batch_teaches
        is False
    )


def test_4079_the_geometry_limits_keep_only_what_differs_from_the_defaults(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("A", "", "segmentation", ["a"])
    assert project.geometry_limits == {}
    changed = store.update(
        project.id, geometry_limits={"min_area": 0.001, "duplicate_iou": 0.9, "island_count": 3}
    )
    assert changed.geometry_limits == {"min_area": 0.001, "island_count": 3}
    assert store.get(project.id).geometry_limits == {"min_area": 0.001, "island_count": 3}
    assert store.update(project.id, geometry_limits={}).geometry_limits == {}, "back to the defaults"
    with pytest.raises(CodedError) as caught:
        store.update(project.id, geometry_limits={"min_area": 5})
    assert caught.value.code == "geometry_limits_invalid"


def test_project_without_the_field_reads_the_default():
    data = {"id": 1, "name": "A", "description": "", "task": "segmentation"}
    project = Project.from_dict(data)
    assert project.segmentation_mode is None and project.effective_segmentation_mode() == "instance"
    assert (
        Project.from_dict({**data, "segmentation_mode": "semantic"}).effective_segmentation_mode()
        == "semantic"
    )
    assert Project.from_dict({**data, "task": "detection"}).effective_segmentation_mode() is None


@pytest.mark.parametrize(
    ("task", "mode", "stored", "code"),
    [
        ("segmentation", None, "instance", None),
        ("segmentation", "", "instance", None),
        ("segmentation", "semantic", "semantic", None),
        ("detection", None, None, None),
        ("detection", "instance", None, "segmentation_mode_wrong_task"),
        ("segmentation", "other", None, "segmentation_mode_invalid"),
    ],
)
def test_check_segmentation_mode(task, mode, stored, code):
    if code:
        with pytest.raises(CodedError) as caught:
            check_segmentation_mode(task, mode)
        assert caught.value.code == code
    else:
        assert check_segmentation_mode(task, mode) == stored


def test_update_keeps_and_drops_the_mode_with_the_task(tmp_path):
    store = ProjectStore(tmp_path)
    store.create("A", "", "segmentation", segmentation_mode="semantic")
    assert store.update(1, name="B").segmentation_mode == "semantic"
    assert store.update(1, task="detection").segmentation_mode is None
    assert store.update(1, task="segmentation").segmentation_mode == "instance"
    assert store.update(1, segmentation_mode="semantic").segmentation_mode == "semantic"


@pytest.mark.parametrize(
    ("task", "classes", "names", "code"),
    [
        ("keypoints", [], [], "keypoint_names_required"),
        ("keypoints", ["person"], ["nose"], None),
        ("regression", [], [], "regression_targets_required"),
        ("regression", ["age"], [], None),
        ("detection", [], [], None),
        ("segmentation", [], [], None),
    ],
)
def test_check_new_project_needs(task, classes, names, code):
    if code:
        with pytest.raises(CodedError) as caught:
            check_new_project_needs(task, classes, names)
        assert caught.value.code == code
    else:
        check_new_project_needs(task, classes, names)


def test_touch_moves_updated_and_ignores_a_missing_project(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("A", "", Task.CLASSIFICATION, ["a"])
    store.touch(project.id)
    assert store.get(project.id).updated >= project.updated
    store.touch(99)


def test_a_project_moved_to_the_deleted_ones_comes_back_whole_under_its_id(tmp_path):
    """#1911: the delete keeps the folder; restore puts it back with every file."""
    store = ProjectStore(tmp_path)
    project = store.create("Cats", "", "detection", ["cat"])
    (store.dir(project.id) / "runs" / "1").mkdir(parents=True)
    (store.dir(project.id) / "runs" / "1" / "best.pt").write_bytes(b"weights")
    copy = store.move_to_deleted(project.id)
    assert store.list() == [] and copy.parent == store.deleted_dir and store.deleted_ids() == [project.id]
    restored = store.restore(copy, project.id)
    assert restored == project and store.get(project.id) == project
    assert (store.dir(project.id) / "runs" / "1" / "best.pt").read_bytes() == b"weights"
    assert not copy.exists() and store.deleted_ids() == []


def test_the_id_of_a_deleted_project_is_not_given_again_even_without_the_counter(tmp_path):
    store = ProjectStore(tmp_path)
    store.create("A", "", "detection")
    store.move_to_deleted(store.create("B", "", "detection").id)
    (tmp_path / "next_id.json").unlink()
    assert store.create("C", "", "detection").id == 3


def test_restore_asks_for_another_name_when_a_project_took_it(tmp_path):
    store = ProjectStore(tmp_path)
    copy = store.move_to_deleted(store.create("Cats", "", "detection").id)
    store.create("cats", "", "detection")
    with pytest.raises(CodedError) as err:
        store.restore(copy, 1)
    assert err.value.code == "project_name_taken" and copy.exists()
    restored = store.restore(copy, 1, " Cats (2) ")
    assert restored.name == "Cats (2)" and store.get(1).name == "Cats (2)"


def test_restore_refuses_an_id_in_the_list_and_a_copy_without_project_file(tmp_path):
    store = ProjectStore(tmp_path)
    copy = store.move_to_deleted(store.create("Cats", "", "detection").id)
    store.dir(1).mkdir()
    with pytest.raises(CodedError) as err:
        store.restore(copy, 1)
    assert err.value.code == "project_in_list"
    (copy / "project.json").unlink()
    with pytest.raises(ProjectNotFound):
        store.restore(copy, 1)


def test_clean_classes_keeps_first_spelling_and_order():
    assert clean_classes([" Cat", "cat", "", "Dog", "DOG", "bird"]) == ["Cat", "Dog", "bird"]
    many = [f"c{i}" for i in range(20000)]
    assert clean_classes(many + many) == many


def test_one_scan_reads_each_project_file_once_and_tells_the_damaged_ones(tmp_path, monkeypatch):
    """#3140: the project list read every project.json twice (readable ones, then damaged ones)."""
    store = ProjectStore(tmp_path)
    store.create("Cats", "", "detection")
    store.create("Dogs", "", "detection")
    (store.dir(2) / "project.json").write_text("{not json", encoding="utf-8")
    (store.dir(1).parent / "notes.txt").write_text("not a project", encoding="utf-8")
    reads = []
    real = projects_module.read_json
    monkeypatch.setattr(projects_module, "read_json", lambda path: reads.append(path) or real(path))
    readable, damaged = store.scan()
    assert [p.name for p in readable] == ["Cats"] and list(damaged) == [2]
    assert len(reads) == 2
    assert [p.id for p in store.list()] == [1] and list(store.damaged()) == [2]


def test_a_workspace_without_projects_folder_lists_nothing(tmp_path):
    store = ProjectStore(tmp_path / "missing")
    assert store.scan() == ([], {})
