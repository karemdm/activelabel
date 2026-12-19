"""Tests of the record of the last save of the annotator in each task."""

from activelabel.workspace import annotator_edits


def test_nothing_is_recorded_for_an_image_no_task_holds(tmp_path):
    annotator_edits.record(tmp_path, "unknown")
    assert annotator_edits.latest(tmp_path) == {}


def test_latest_reads_the_times_by_task_id(tmp_path):
    (tmp_path / "annotator_edits.json").write_text('{"2": "2026-01-01T00:00:00+00:00"}', encoding="utf-8")
    assert annotator_edits.latest(tmp_path) == {2: "2026-01-01T00:00:00+00:00"}
