"""Changing the task or the classes of a project decides about its ground truth, without the web layer."""

import pytest

from activelabel.annotations import project_changes
from activelabel.annotations.project_changes import (
    DecisionRequired,
    change_project,
    classes_used,
    decide_class_removal,
    decide_task_change,
    label_counts,
    with_classes,
)
from activelabel.core.errors import CodedError
from activelabel.labels.history import image_history, load_history, record_changes
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_lock,
    annotations_path,
    load_annotations,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import list_backups
from activelabel.workspace.projects import ProjectStore

BOX = [0.1, 0.1, 0.3, 0.3]


def _gt(task=Task.DETECTION):
    images = {1: [Label("cat", BOX), Label("dog", BOX)], 2: [Label("cat", BOX)], 3: []}
    return AnnotationSet(task, ["cat", "dog"], images, {})


def _store(tmp_path, task="detection"):
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", task, ["cat", "dog"])
    save_annotations(store.dir(project.id), _gt(Task(task)))
    return store, project


def test_counts_and_classes_used():
    assert label_counts(_gt()) == (2, 3)
    used = classes_used(_gt(), {"cat"})
    assert used == {"dog": {"labels": 1, "ids": {1}}}


def test_task_change_needs_a_decision():
    with pytest.raises(DecisionRequired) as caught:
        decide_task_change(_gt(), Task.CLASSIFICATION, None)
    assert caught.value.code == "task_change_annotations"
    assert caught.value.params["images"] == 2 and "discard" in caught.value.params["options"]


def test_no_decision_when_the_task_stays_or_there_are_no_labels():
    assert decide_task_change(_gt(), Task.DETECTION, None) == (None, None)
    assert decide_task_change(None, Task.CLASSIFICATION, None) == (None, None)
    assert decide_task_change(AnnotationSet(Task.DETECTION, [], {}, {}), Task.CLASSIFICATION, None) == (
        None,
        None,
    )


def test_discard_and_convert_summaries():
    result, converted = decide_task_change(_gt(), Task.CLASSIFICATION, "discard")
    assert result == {"action": "discard", "images": 2, "labels": 3} and converted is None
    result, converted = decide_task_change(_gt(), Task.CLASSIFICATION, "convert")
    assert result is not None and result["action"] == "convert" and converted is not None


def test_an_impossible_conversion_is_refused():
    with pytest.raises(CodedError) as caught:
        decide_task_change(_gt(Task.CLASSIFICATION), Task.DETECTION, "convert")
    assert caught.value.code == "annotations_not_convertible" and not isinstance(
        caught.value, DecisionRequired
    )


def test_removing_used_classes_needs_a_decision_then_cleans():
    with pytest.raises(DecisionRequired) as caught:
        decide_class_removal(["cat"], None, _gt())
    assert caught.value.code == "classes_in_use"
    assert caught.value.params["classes"] == [{"name": "dog", "labels": 1, "images": 1}]
    result, cleaned = decide_class_removal(["cat"], "remove_annotations", _gt())
    assert result == {"removed_labels": 1, "images": 1}
    assert cleaned is not None and [lb.label for lb in cleaned.images[1]] == ["cat"]
    assert decide_class_removal(["cat", "dog", "bird"], None, _gt()) == (None, None)


class _Project:
    """A project that only has classes."""

    classes = ["Cat", "Bird"]


class _BackupSpy:
    """Stands in for ``make_backup``: notes whether the annotations lock is held, then makes the backup."""

    def __init__(self, real):
        self.real = real
        self.held = []

    def __call__(self, project_dir, reason=""):
        self.held.append(annotations_lock(project_dir)._is_owned())  # noqa: SLF001 - held since the load
        return self.real(project_dir, reason)


def test_with_classes_takes_the_spelling_of_the_project():
    annotations = AnnotationSet(Task.DETECTION, ["cat"], {1: [Label("cat", BOX)]}, {})

    assert with_classes(annotations, _Project()).classes == ["Cat", "Bird"]  # type: ignore[arg-type]
    assert annotations.images[1][0].label == "Cat"


def test_with_classes_keeps_the_history_of_the_labels_renamed_by_case(tmp_path):
    record_changes(tmp_path, {"1": ([], [Label("cat", BOX)])})
    stamps = list(load_history(tmp_path)["1"]["stamps"].values())
    annotations = AnnotationSet(Task.DETECTION, ["cat"], {"1": [Label("cat", BOX)]}, {})
    with_classes(annotations, _Project(), tmp_path)  # type: ignore[arg-type]
    assert image_history(load_history(tmp_path)["1"], annotations.images["1"])["stamps"] == stamps


def test_change_project_discards_with_a_backup(tmp_path):
    store, project = _store(tmp_path)
    change = change_project(
        store, project.id, {"task": Task.CLASSIFICATION}, task=Task.CLASSIFICATION, annotations="discard"
    )
    assert change.annotations_result == {"action": "discard", "images": 2, "labels": 3}
    assert not annotations_path(store.dir(project.id)).exists()
    assert list_backups(store.dir(project.id))


def test_change_project_refused_changes_nothing(tmp_path):
    store, project = _store(tmp_path)
    with pytest.raises(DecisionRequired):
        change_project(store, project.id, {"classes": ["cat"]}, classes=["cat"])
    assert store.get(project.id).classes == ["cat", "dog"]
    assert len(load_annotations(store.dir(project.id)).images[1]) == 2


def test_change_project_removes_labels_of_removed_classes(tmp_path):
    store, project = _store(tmp_path)
    change = change_project(
        store, project.id, {"classes": ["cat"]}, classes=["cat"], classes_action="remove_annotations"
    )
    assert change.classes_result == {"removed_labels": 1, "images": 1}
    found = load_annotations(store.dir(project.id))
    assert found.classes == ["cat"] and [lb.label for lb in found.images[1]] == ["cat"]


def test_change_project_holds_the_annotations_lock_while_it_backs_up(tmp_path, monkeypatch):
    store, project = _store(tmp_path)
    spy = _BackupSpy(project_changes.make_backup)
    monkeypatch.setattr(project_changes, "make_backup", spy)
    change_project(
        store, project.id, {"task": Task.CLASSIFICATION}, task=Task.CLASSIFICATION, annotations="discard"
    )
    assert spy.held == [True]
