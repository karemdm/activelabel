"""The ``stale`` counts of the dataset versions, kept between requests (#1953)."""

import pytest
from dataset_cases import balanced, build, build_with, codes, plan, tasks_of, video_case

from activelabel.core import storage
from activelabel.core.storage import write_json
from activelabel.datasets import stale
from activelabel.datasets import store as store_module
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.labels.provenance import ACCEPTED_BATCH
from activelabel.workspace.projects import ProjectStore
from activelabel.workspace.tasks_store import TaskStore


@pytest.fixture
def counted(monkeypatch):
    """Count the recounts of a version, with files old enough to be trusted by their stamp.

    Args:
        monkeypatch: pytest's monkeypatch.

    Returns:
        A list that gets one entry per recount.
    """
    monkeypatch.setattr(stale, "RACY_NANOSECONDS", 0)
    monkeypatch.setattr(storage, "RACY_NANOSECONDS", 0)
    calls = []
    real = stale._count
    monkeypatch.setattr(stale, "_count", lambda *args: calls.append(1) or real(*args))
    return calls


def test_the_counts_are_kept_until_the_labels_or_the_images_change(tmp_path, counted):
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    store.create(plan(pdir, project, seed=3))
    assert [v["stale"]["changed_images"] for v in store.versions()] == [0, 0]
    assert len(counted) == 2
    store.versions()
    store.get(1)
    assert len(counted) == 2, "nothing changed: no recount"
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert [v["stale"]["changed_images"] for v in store.versions()] == [1, 1]
    assert len(counted) == 4
    Manifest(pdir).set_status(["i001"], "excluded")
    assert [v["stale"]["excluded"] for v in store.versions()] == [1, 1]
    store.set_note(2, "edited")
    assert [v["note"] for v in store.versions()] == ["edited", ""]
    assert len(counted) == 7, "a new note reads that version again, the other keeps its counts"


def test_a_just_written_file_is_counted_again_every_time(tmp_path, monkeypatch):
    """A file changed in the last two seconds may change again with the same stamp: it is not trusted."""
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    calls = []
    real = stale._count
    monkeypatch.setattr(stale, "_count", lambda *args: calls.append(1) or real(*args))
    store.versions()
    store.versions()
    assert len(calls) == 2


def test_the_list_without_counts_does_not_count(tmp_path, counted):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    listed = store.versions(stale=False)
    assert [(v["version"], v["stale"], v["incomplete"]) for v in listed] == [(1, None, False)]
    assert counted == []


def test_the_shared_summary_is_not_changed_by_a_caller(tmp_path, counted):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project), "note")
    store.versions()[0]["stats"]["changed"] = True
    assert "changed" not in store.versions()[0]["stats"]


def test_a_deleted_version_leaves_the_list(tmp_path, counted):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project, seed=1))
    store.create(plan(pdir, project, seed=2))  # the same split again would give v1 back (#2033)
    store.versions()
    store.delete(2)
    assert [v["version"] for v in store.versions()] == [1]


def test_the_list_without_counts_does_not_check_the_leaks_again(tmp_path, counted, monkeypatch):
    pdir, project = build(tmp_path, balanced(10), tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    rechecked = []
    monkeypatch.setattr(store_module, "with_current_leaks", lambda item, *args: rechecked.append(1) or item)
    store.versions(stale=False)
    assert rechecked == []
    store.versions()
    assert rechecked == [1]


def test_the_images_behind_the_counts_are_listed_with_their_kind(tmp_path):
    spec = {**balanced(10), "x0": None}
    pdir, project = build(tmp_path, spec, tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]
    annotations.images["x0"] = [Label("a", bbox=[0, 0, 1, 1])]  # not in the version: annotated since
    save_annotations(pdir, annotations)
    Manifest(pdir).set_status(["i001"], "excluded")
    found = stale.stale_images(pdir, store._file(1))
    assert found == {"i000": "changed_images", "i001": "excluded", "x0": "outside"}
    counts = store.get(1)["stale"]
    assert {k: v for k, v in counts.items() if v} == {"changed_images": 1, "excluded": 1, "outside": 1}


def test_a_version_file_gone_lists_nothing(tmp_path):
    pdir, _ = build(tmp_path, balanced(4), tasks=None)
    assert stale.stale_images(pdir, pdir / "datasets" / "v9.json") is None


def test_4495_a_version_with_filled_boxes_is_fresh_when_made(tmp_path):
    box, moved = [0, 0, 0.5, 0.5], [0.1, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(8)}
    spec["filled"] = [Label("a", bbox=box, track=3, interpolated=True)]
    spec["both"] = [Label("a", bbox=box, track=3, interpolated=True), Label("a", bbox=moved, track=3)]
    pdir, project = build_with(tmp_path, "detection", spec)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    assert stale.stale_images(pdir, store._file(1)) == {}


@pytest.mark.parametrize("videos", ["auto", "whole"])
def test_4494_a_new_version_is_fresh_and_a_frame_it_left_out_counts_once_edited(tmp_path, videos):
    pdir, project = video_case(tmp_path, tasks=None)
    store = DatasetStore(pdir)
    made = plan(pdir, project, videos=videos)
    assert store.create(made)["stale"] == stale.FRESH
    assert stale.stale_images(pdir, store._file(1)) == {}
    left = sorted(store.read(1)["left_out_at_creation"])
    placed = {i for ids in made.parts.values() for i in ids}
    assert bool(left) is (videos == "auto") and not set(left) & placed  # the safety gap of the cut video
    edited = left[0] if left else sorted(placed)[0]
    annotations = load_annotations(pdir)
    annotations.images[edited] = [Label("rare", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert stale.stale_images(pdir, store._file(1)) == {edited: "outside" if left else "changed_images"}


def _legacy(store, number):
    """Make a version look made before it kept what it left out (#4494): no ``left_out_at_creation``."""
    data = store.read(number)
    data.pop(stale.LEFT_OUT)
    write_json(store._file(number), data, indent=None)


@pytest.mark.parametrize("old", [False, True])
def test_4527_a_version_of_one_task_ignores_the_images_of_the_others(tmp_path, old):
    pdir, project = build(tmp_path, balanced(40), tasks=tasks_of(2, 40))
    store = DatasetStore(pdir)
    store.create(plan(pdir, project, tasks=[TaskStore(pdir).load()[0].id]))
    if old:
        _legacy(store, 1)
    assert stale.stale_images(pdir, store._file(1)) == {}
    other = TaskStore(pdir).load()[1].images[0]  # the first image of task 2
    annotations = load_annotations(pdir)
    annotations.images[other] = [Label("rare", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert stale.stale_images(pdir, store._file(1)) == {}, "an edit in task 2 does not touch a task-1 version"
    TaskStore(pdir).create(images=["new"])
    Manifest(pdir).add([ImageRecord("new", "new.png", "images/new.png", 8, 8, 1, "t")])
    annotations.images["new"] = [Label("a", bbox=[0, 0, 0.5, 0.5])]
    save_annotations(pdir, annotations)
    assert stale.stale_images(pdir, store._file(1)) == {}, "an image of a new task is not in it either"
    store.create(plan(pdir, project))  # every task
    assert stale.stale_images(pdir, store._file(2)) == {}
    annotations.images[other] = [Label("b", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert stale.stale_images(pdir, store._file(2)) == {other: "changed_images"}


@pytest.mark.parametrize("old", [False, True])
def test_4527_images_accepted_in_a_batch_stay_out_while_the_project_keeps_them_out(tmp_path, old):
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    annotations = load_annotations(pdir)
    for image_id in ("i000", "i001"):
        annotations.images[image_id] = [Label("a", bbox=[0, 0, 0.5, 0.5], source=ACCEPTED_BATCH)]
    save_annotations(pdir, annotations)
    store = DatasetStore(pdir)
    made = plan(pdir, project)
    assert "batch_left_out" in codes(made)
    store.create(made)
    if old:
        _legacy(store, 1)
    assert stale.stale_images(pdir, store._file(1)) == {}
    annotations.images["i002"] = [Label("b", bbox=[0, 0, 0.5, 0.5], source=ACCEPTED_BATCH)]
    save_annotations(pdir, annotations)
    assert stale.stale_images(pdir, store._file(1)) == {"i002": "changed_images"}, "in the version: changed"
    ProjectStore(tmp_path / "projects").update(project.id, batch_teaches=True)
    assert set(stale.stale_images(pdir, store._file(1))) == {"i000", "i001", "i002"}, "they teach now"


def test_4527_a_version_made_before_it_kept_its_gap_leaves_the_gap_out(tmp_path):
    pdir, project = video_case(tmp_path, tasks=None)
    store = DatasetStore(pdir)
    made = plan(pdir, project, videos="auto")
    store.create(made)
    assert store.read(1)[stale.LEFT_OUT], "the case cuts the video"
    _legacy(store, 1)
    assert stale.stale_images(pdir, store._file(1)) == {}
    assert stale.LEFT_OUT not in store.read(1), "a check does not write the version"
