"""Tests of the trash of deleted projects (``activelabel.web.core.project_trash``)."""

import threading

import pytest

from activelabel.core.errors import CodedError
from activelabel.fiftyone_bridge.names import record_name
from activelabel.web.core import project_trash
from activelabel.workspace.projects import ProjectStore


def _deleted(store, name, data=b"x"):
    project = store.create(name, "", "classification", ["a", "b"])
    (store.dir(project.id) / "images").mkdir()
    (store.dir(project.id) / "images" / "a.jpg").write_bytes(data)
    return store.move_to_deleted(project.id).name


def test_the_trash_lists_the_last_deleted_first_with_name_task_and_size(tmp_path):
    store = ProjectStore(tmp_path)
    first, second = _deleted(store, "Cats", b"12345"), _deleted(store, "Dogs")
    (store.deleted_dir / "notes.txt").write_text("not a copy")
    (store.deleted_dir / "7-badstamp").mkdir()
    items = project_trash.list_trash(store)
    assert [(i.id, i.project_id, i.name, i.task) for i in items] == [
        (second, 2, "Dogs", "classification"),
        (first, 1, "Cats", "classification"),
    ]
    assert items[1].bytes > 5 and items[1].deleted_at.endswith("Z")
    assert [i.bytes for i in project_trash.list_trash(store, sizes=False)] == [0, 0]


def test_a_copy_with_a_damaged_project_file_is_listed_by_its_id(tmp_path):
    store = ProjectStore(tmp_path)
    copy = _deleted(store, "Cats")
    (store.deleted_dir / copy / "project.json").write_text("{broken", encoding="utf-8")
    [item] = project_trash.list_trash(store)
    assert (item.name, item.task) == ("#1", "")


def test_an_unknown_copy_is_not_found(tmp_path):
    store = ProjectStore(tmp_path)
    for copy_id in ("1-20260101T000000000000", "..", "1"):
        with pytest.raises(project_trash.TrashCopyNotFound):
            project_trash.find_copy(store, copy_id)


def test_restore_puts_the_project_back_and_takes_a_new_name(tmp_path):
    store = ProjectStore(tmp_path)
    copy = _deleted(store, "Cats")
    store.create("Cats", "", "detection")
    with pytest.raises(CodedError):
        project_trash.restore(store, copy)
    assert project_trash.restore(store, copy, "Cats old").name == "Cats old"
    assert (store.dir(1) / "images" / "a.jpg").exists() and project_trash.list_trash(store) == []


def test_deleting_a_copy_for_good_leaves_nothing_and_names_its_fiftyone_dataset(tmp_path):
    store = ProjectStore(tmp_path)
    copy = _deleted(store, "Cats")
    record_name(store.deleted_dir / copy, "activelabel-1-abc12345")
    assert project_trash.delete_copy(store, copy) == (1, "activelabel-1-abc12345")
    assert list(store.deleted_dir.iterdir()) == [] and project_trash.wait_for_removals()
    assert list(tmp_path.glob(".trash-*")) == []
    other = _deleted(store, "Dogs")
    assert project_trash.delete_copy(store, other) == (2, None)


class _HeldRemoval:
    """Stands for shutil.rmtree and waits until the test lets it remove the folder."""

    def __init__(self, real):
        self.real, self.go = real, threading.Event()

    def __call__(self, folder, ignore_errors=False):
        assert self.go.wait(10)
        self.real(folder, ignore_errors=ignore_errors)


def test_deleting_a_copy_for_good_answers_before_its_files_are_removed(tmp_path, monkeypatch):
    """#3140: 36 s for a project of 20,000 images; the copy leaves the trash at once, the files after."""
    store = ProjectStore(tmp_path)
    copy, other = _deleted(store, "Cats"), _deleted(store, "Dogs")
    held = _HeldRemoval(project_trash.shutil.rmtree)
    monkeypatch.setattr(project_trash.shutil, "rmtree", held)
    assert project_trash.delete_copy(store, copy) == (1, None)
    assert project_trash.delete_copy(store, other) == (2, None)
    assert project_trash.list_trash(store) == [] and len(list(tmp_path.glob(".trash-*"))) == 2
    assert not project_trash.wait_for_removals(0.1)
    held.go.set()
    assert project_trash.wait_for_removals() and list(tmp_path.glob(".trash-*")) == []
