import json
import os
import threading
import time
from datetime import UTC, datetime, timedelta

import pytest

from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.workspace.tasks_store import (
    ImageTask,
    TaskClosed,
    TaskNotFound,
    TaskStore,
    as_shown,
    check_job_size,
    is_cut_off_empty,
    is_stale,
    jobs,
)


def _task(n: int, job_size: int | None) -> ImageTask:
    return ImageTask(1, "T", "now", job_size, [f"i{k}" for k in range(n)])


def test_jobs_math():
    hundred = jobs(_task(100, 10))
    assert [(j.n, j.first, j.last) for j in hundred] == [(k, k * 10 - 9, k * 10) for k in range(1, 11)]
    assert [len(j.image_ids) for j in jobs(_task(25, 10))] == [10, 10, 5]
    last = jobs(_task(25, 10))[-1]
    assert (last.first, last.last, last.image_ids[0]) == (21, 25, "i20")
    only = jobs(_task(7, None))
    assert len(only) == 1 and (only[0].first, only[0].last) == (1, 7)
    assert jobs(_task(0, 10)) == []


def test_job_size_validation():
    assert check_job_size(None) is None and check_job_size(5) == 5
    for bad in (0, -1, 2.5, "3", True):
        with pytest.raises(ValueError):
            check_job_size(bad)


def test_create_append_close_rename_delete(tmp_path):
    store = TaskStore(tmp_path)
    assert store.load() == []
    first = store.create("  A ", 10, ["a", "b"], open=True)
    assert (first.id, first.name, first.open) == (1, "A", True)
    store.append(1, ["c", "a"])  # a is already there
    assert store.get(1).images == ["a", "b", "c"]
    second = store.create("B")  # creating a task closes the open one
    assert second.id == 2 and store.get(1).open is False
    with pytest.raises(TaskClosed):
        store.append(1, ["d"])
    assert store.rename(2, "Field").name == "Field"
    with pytest.raises(ValueError):
        store.rename(2, " ")
    with pytest.raises(ValueError):
        store.create("X", 0)
    assert store.delete(1) == ["a", "b", "c"]
    with pytest.raises(TaskNotFound):
        store.get(1)
    assert store.create("C").id == 3  # ids are never reused
    assert TaskStore(tmp_path).next_id() == 4  # persisted


def test_remove_images_drops_empty_tasks(tmp_path):
    store = TaskStore(tmp_path)
    store.create("A", None, ["a", "b"])
    store.create("B", None, ["c"])
    task_of_c = store.task_of("c")
    assert task_of_c is not None and task_of_c.id == 2 and store.task_of("zzz") is None
    assert store.remove_images(["a", "c", "nope"]) == 2
    assert [(t.id, t.images) for t in store.load()] == [(1, ["b"])]


def test_remove_images_keeps_each_job_its_images(tmp_path):
    store = TaskStore(tmp_path)
    ids = [f"i{k}" for k in range(16)]
    store.create("A", 8, ids)
    store.remove_images(ids[:3])
    task = store.load()[0]
    assert [(j.n, j.first, j.last, j.image_ids) for j in jobs(task)] == [
        (1, 1, 5, ids[3:8]),
        (2, 6, 13, ids[8:]),
    ]
    store.remove_images(ids[3:8])  # a job left empty disappears, the other keeps its number
    assert [(j.n, j.image_ids) for j in jobs(store.load()[0])] == [(2, ids[8:])]


def test_jobs_follow_the_jobs_the_tool_made(tmp_path):
    store = TaskStore(tmp_path)
    ids = [f"i{k}" for k in range(24)]
    store.create("A", 8, ids)
    store.remove_images(ids[8:16])  # job 2 emptied: jobs 1 and 3 left
    assert [j.n for j in jobs(store.get(1))] == [1, 3]
    assert store.follow_jobs(1, [8, 8]).job_sizes is None  # as the tool made them: numbers close up
    assert [(j.n, j.image_ids) for j in jobs(store.get(1))] == [(1, ids[:8]), (2, ids[16:])]
    store.remove_images(ids[:3])
    assert store.follow_jobs(1, [5, 8]).job_sizes == [5, 8]  # kept as they are in the tool
    assert store.follow_jobs(1, [8, 5]).job_sizes is None  # cut in plain chunks there
    assert [(j.n, j.image_ids) for j in jobs(store.get(1))] == [(1, ids[3:8] + ids[16:19]), (2, ids[19:])]
    with pytest.raises(TaskNotFound):
        store.follow_jobs(9, [1])


def test_migration_creates_task_one(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add([ImageRecord(f"id{k}", f"{k}.jpg", f"images/id{k}.jpg", 8, 8, 1, "t") for k in (3, 1, 2)])
    store = TaskStore(tmp_path)
    tasks = store.load()
    assert len(tasks) == 1
    assert (tasks[0].id, tasks[0].name, tasks[0].job_size) == (1, "Task 1", None)
    assert tasks[0].images == ["id3", "id1", "id2"]
    assert (tmp_path / "tasks.json").exists() and store.next_id() == 2


def _settle(folder) -> None:
    """Move the files of a project a minute back, as in a project in use."""
    then = time.time() - 60
    for file in folder.glob("*.json"):
        os.utime(file, (then, then))


def _no_listing(_self):
    """Stand in for the list of every image of the project, which a known placing does not need."""
    raise AssertionError("every image was listed again")


def test_a_read_of_the_tasks_lists_the_images_again_only_after_a_change(tmp_path, monkeypatch):
    manifest = Manifest(tmp_path)
    manifest.add([ImageRecord(f"id{k}", f"{k}.jpg", f"images/id{k}.jpg", 8, 8, 1, "t") for k in range(3)])
    TaskStore(tmp_path).load()  # task 1 takes the images
    _settle(tmp_path)
    assert TaskStore(tmp_path).load()[0].images == ["id0", "id1", "id2"]  # no orphan: placing known
    with monkeypatch.context() as patch:
        patch.setattr(Manifest, "ids", _no_listing)
        assert TaskStore(tmp_path).load()[0].images == ["id0", "id1", "id2"]
    manifest.add([ImageRecord("id9", "9.jpg", "images/id9.jpg", 8, 8, 1, "t")])
    assert [t.images for t in TaskStore(tmp_path).load()] == [["id0", "id1", "id2"], ["id9"]]


def test_no_images_no_file(tmp_path):
    assert TaskStore(tmp_path).load() == []
    assert not (tmp_path / "tasks.json").exists()


def test_concurrent_creates_get_distinct_ids(tmp_path):
    store = TaskStore(tmp_path)
    threads = [threading.Thread(target=lambda: TaskStore(tmp_path).create("T")) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(t.id for t in store.load()) == list(range(1, 9))


def test_orphans_are_healed_into_one_closed_task(tmp_path):
    manifest = Manifest(tmp_path)
    manifest.add([ImageRecord("a", "a.jpg", "images/a.jpg", 8, 8, 1, "t")])
    store = TaskStore(tmp_path)
    assert [t.id for t in store.load()] == [1]
    manifest.add([ImageRecord(k, f"{k}.jpg", f"images/{k}.jpg", 8, 8, 1, "t") for k in ("c", "b")])
    tasks = store.load()
    assert [(t.id, t.name, t.images, t.open) for t in tasks] == [
        (1, "Task 1", ["a"], False),
        (2, "Task 2", ["c", "b"], False),
    ]
    assert len(store.load()) == 2  # saved, not repeated


def test_the_automatic_name_comes_from_the_tasks_that_exist(tmp_path):
    store = TaskStore(tmp_path)
    assert store.create().name == "Task 1"
    gone = store.create(open=True)  # an upload that added nothing is removed again
    assert gone.name == "Task 2"
    store.delete(gone.id)
    assert store.create().name == "Task 2"  # the number did not advance, the id did
    assert store.get(3).id == 3
    store.create("Field")
    store.create("task 9")  # a name of the same shape counts, whatever its case
    assert store.create().name == "Task 10"


def _age(tmp_path, task_id, seconds):
    """Make a task look as if its last upload chunk came ``seconds`` ago."""
    data = json.loads((tmp_path / "tasks.json").read_text(encoding="utf-8"))
    old = (datetime.now(UTC) - timedelta(seconds=seconds)).isoformat(timespec="seconds")
    for task in data["tasks"]:
        if task["id"] == task_id:
            task["touched"] = old
    (tmp_path / "tasks.json").write_text(json.dumps(data), encoding="utf-8")


def test_an_upload_left_open_is_closed_and_marked_incomplete(tmp_path):
    store = TaskStore(tmp_path)
    store.create("A", images=["a"], open=True)
    store.create("B", images=["b"], open=True)  # starting B closed A: that upload was cut off
    assert [(t.open, t.incomplete) for t in store.load()] == [(False, True), (True, False)]
    assert store.close_stale(3600) == []  # B's last chunk came just now: its upload may still be running
    _age(tmp_path, 2, 7200)
    assert [t.id for t in store.close_stale(3600)] == [2]
    assert [(t.open, t.incomplete) for t in store.load()] == [(False, True), (False, True)]
    assert store.close_stale(0) == []  # nothing is open any more


def test_a_cut_off_upload_that_added_nothing_leaves_no_empty_task(tmp_path):
    """#1828: an upload of duplicates only that never closed its task leaves no task behind."""
    store = TaskStore(tmp_path)
    store.create("Zip", images=[], open=True)
    store.create("Video", images=["v"])  # starting another task cuts the empty upload off
    assert [t.name for t in store.load()] == ["Video"]
    store.create("Late", images=[], open=True)
    _age(tmp_path, 3, 7200)
    assert is_cut_off_empty(store.load()[-1], 3600)
    assert store.close_stale(3600) == []
    assert [t.name for t in store.load()] == ["Video"]


def test_a_cut_off_upload_is_shown_closed_before_it_is_saved_so(tmp_path):
    store = TaskStore(tmp_path)
    store.create("A", images=["a"], open=True)
    fresh = store.load()[0]
    assert not is_stale(fresh, 3600) and as_shown(fresh, 3600) is fresh
    _age(tmp_path, 1, 7200)
    old = store.load()[0]
    assert is_stale(old, 3600)
    shown = as_shown(old, 3600)
    assert (shown.open, shown.incomplete, shown.touched) == (False, True, "")
    assert store.load()[0].open is True  # showing it saved nothing
    assert not is_stale(shown, 0)  # a closed task is never stale


def test_appending_keeps_an_upload_alive_and_closing_it_is_complete(tmp_path):
    store = TaskStore(tmp_path)
    store.create("A", images=["a"], open=True)
    _age(tmp_path, 1, 7200)
    store.append(1, ["b"])  # a new chunk arrived
    assert store.close_stale(3600) == []
    assert store.close(1).incomplete is False
    assert store.close_stale(0) == []


def test_a_task_saved_before_the_marks_existed_still_loads(tmp_path):
    (tmp_path / "tasks.json").write_text(
        json.dumps(
            {
                "next_id": 2,
                "tasks": [
                    {"id": 1, "name": "A", "created": "2026-01-01T00:00:00+00:00", "job_size": None},
                ],
            }
        ),
        encoding="utf-8",
    )
    (task,) = TaskStore(tmp_path).load()
    assert (task.open, task.incomplete) == (False, False)


def test_a_time_saved_without_a_zone_counts_as_utc():
    task = ImageTask(1, "T", "2020-01-01T00:00:00", None, ["a"], open=True)
    assert is_stale(task, 3600) and not is_stale(ImageTask(1, "T", "2020-01-01T00:00:00", None, ["a"]), 0)


def test_tasks_are_saved_compact_and_an_indented_file_still_loads(tmp_path):
    store = TaskStore(tmp_path)
    store.create("A", images=["a"])
    text = (tmp_path / "tasks.json").read_text(encoding="utf-8")
    assert chr(10) not in text.strip()
    (tmp_path / "tasks.json").write_text(json.dumps(json.loads(text), indent=1), encoding="utf-8")
    assert [t.name for t in TaskStore(tmp_path).load()] == ["A"]


def test_loaded_tasks_are_copies_of_the_cached_file(tmp_path):
    """The parse is cached (#902): changing a loaded task must not change the next load."""
    store = TaskStore(tmp_path)
    store.create("A", images=["a"])
    first = store.load()[0]
    first.images.append("x")
    first.name = "changed"
    again = store.load()[0]
    assert (again.name, again.images) == ("A", ["a"])
    store.rename(1, "B")
    assert store.load()[0].name == "B"
