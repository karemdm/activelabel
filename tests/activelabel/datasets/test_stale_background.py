"""The ``stale`` counts of a large project, counted in the background, saved beside each version (#3245)."""

from functools import partial

import pytest
from dataset_cases import balanced, build, plan

from activelabel.core import storage
from activelabel.datasets import stale, stale_background
from activelabel.datasets.stale_background import saved_path, wait_for_counts
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations, save_annotations


@pytest.fixture
def large(monkeypatch):
    """Every project counts as large, with files old enough to be trusted by their stamp.

    Args:
        monkeypatch: pytest's monkeypatch.

    Returns:
        A list that gets one entry per count of the versions.
    """
    monkeypatch.setattr(stale_background, "BACKGROUND_FROM", 1)
    monkeypatch.setattr(stale, "RACY_NANOSECONDS", 0)
    monkeypatch.setattr(storage, "RACY_NANOSECONDS", 0)
    calls = []
    real = stale_background.versions_stale
    monkeypatch.setattr(stale_background, "versions_stale", lambda *args: calls.append(1) or real(*args))
    return calls


def _counted(store):
    """The versions once the counts asked by a first look are done."""
    store.versions()
    assert wait_for_counts(30)
    return store.versions()


def _change_a_label(pdir):
    """Give the first image a label of another class."""
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)


def test_the_list_answers_at_once_and_shows_the_counts_once_they_are_done(tmp_path, large):
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    first = store.versions()[0]
    assert first["stale"] is None and first["stale_checking"] is True  # nothing saved yet
    assert wait_for_counts(30)
    shown = store.versions()[0]
    assert shown["stale"]["changed_images"] == 0 and shown["stale_checking"] is False
    assert saved_path(store._file(1)).is_file()
    store.versions()
    assert len(large) == 1, "nothing changed: no count"


def test_a_label_change_shows_the_last_counts_then_the_new_ones(tmp_path, large):
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    store.create(plan(pdir, project, seed=3))
    assert [v["stale"]["changed_images"] for v in _counted(store)] == [0, 0]
    _change_a_label(pdir)
    late = store.versions()
    assert [(v["stale"]["changed_images"], v["stale_checking"]) for v in late] == [(0, True), (0, True)]
    assert wait_for_counts(30)
    assert [(v["stale"]["changed_images"], v["stale_checking"]) for v in store.versions()] == [(1, False)] * 2
    Manifest(pdir).set_status(["i001"], "excluded")
    assert [v["stale"]["excluded"] for v in _counted(store)] == [1, 1]


def test_after_a_start_nothing_is_counted_while_nothing_changed(tmp_path, large):
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    _change_a_label(pdir)
    counted = _counted(store)[0]["stale"]
    stale._PROJECTS.clear()  # what a new process knows of the project
    calls = len(large)
    shown = DatasetStore(pdir).versions()[0]
    assert shown["stale"] == counted and shown["stale_checking"] is False
    assert len(large) == calls and wait_for_counts(30)


def test_a_deleted_version_leaves_no_saved_counts(tmp_path, large):
    pdir, project = build(tmp_path, balanced(20), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    _counted(store)
    saved = saved_path(store._file(1))
    assert saved.is_file()
    store.delete(1)
    assert not saved.exists() and store.versions() == []


def test_a_small_project_is_counted_in_the_request(tmp_path, monkeypatch):
    monkeypatch.setattr(stale, "RACY_NANOSECONDS", 0)
    pdir, project = build(tmp_path, balanced(20), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    _change_a_label(pdir)
    shown = store.versions()[0]
    assert shown["stale"]["changed_images"] == 1 and shown["stale_checking"] is False
    assert not saved_path(store._file(1)).exists()


def _deleted_first(store, write, path, data, **kwargs):
    """Delete version 1, then write: the deletion lands between the check and the write (#4534)."""
    store.delete(1)
    write(path, data, **kwargs)


def test_4534_a_version_deleted_while_counted_leaves_no_saved_counts(tmp_path, monkeypatch):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    version = store._file(1)
    write = partial(_deleted_first, store, stale_background.write_json)
    monkeypatch.setattr(stale_background, "write_json", write)
    stale_background._count_and_save(pdir, {1: version})
    assert not saved_path(version).exists()
