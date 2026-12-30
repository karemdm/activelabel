"""Tests of the record of the last save of the annotator in each task."""

from activelabel.workspace import annotator_edits
from activelabel.workspace.tasks_store import TaskStore


def test_nothing_is_recorded_for_an_image_no_task_holds(tmp_path):
    annotator_edits.record(tmp_path, "unknown")
    assert annotator_edits.latest(tmp_path) == {}


def test_latest_reads_the_times_by_task_id(tmp_path):
    (tmp_path / "annotator_edits.json").write_text('{"2": "2026-01-01T00:00:00+00:00"}', encoding="utf-8")
    assert annotator_edits.latest(tmp_path) == {2: "2026-01-01T00:00:00+00:00"}


def test_a_save_is_noted_on_the_task_of_the_image_and_the_next_one_replaces_it(tmp_path):
    TaskStore(tmp_path).create("T", None, ["a"], open=True)
    TaskStore(tmp_path).create("U", None, ["b"])
    annotator_edits.record(tmp_path, "a")
    first = annotator_edits.latest(tmp_path)
    assert list(first) == [1] and first[1]
    annotator_edits.record(tmp_path, "b")
    annotator_edits.record(tmp_path, "a")
    assert sorted(annotator_edits.latest(tmp_path)) == [1, 2]


def test_nothing_is_noted_while_the_tasks_file_is_damaged(tmp_path):
    (tmp_path / "tasks.json").write_text("[1, 2]", encoding="utf-8")
    annotator_edits.record(tmp_path, "a")
    assert not (tmp_path / "annotator_edits.json").exists()
