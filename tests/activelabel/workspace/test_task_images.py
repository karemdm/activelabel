import pytest

from activelabel.core.errors import CodedError
from activelabel.images.manifest import ImageRecord
from activelabel.workspace import task_images
from activelabel.workspace.tasks_store import TaskStore


def _records(*ids):
    return [ImageRecord(k, f"{k}.jpg", f"images/{k}.jpg", 8, 8, 1, "t") for k in ids]


def _project_with_task(tmp_path, ids, job_size=None):
    TaskStore(tmp_path).create("T", job_size, list(ids), open=True)
    return _records(*ids)


def test_a_job_without_its_task_and_an_unknown_task_are_refused(tmp_path):
    with pytest.raises(CodedError) as no_task:
        task_images.in_task(tmp_path, [], None, 1)
    assert no_task.value.code == "task_required"
    with pytest.raises(CodedError) as unknown:
        task_images.in_task(tmp_path, [], 9, None)
    assert unknown.value.code == "task_not_found"
    with pytest.raises(CodedError) as ids:
        task_images.task_image_ids(tmp_path, 9)
    assert ids.value.code == "task_not_found"


def test_without_a_task_every_image_is_kept(tmp_path):
    records = _records("a", "b")
    assert task_images.in_task(tmp_path, records, None, None) == records


def test_a_task_keeps_its_images_in_task_order_and_skips_the_missing_ones(tmp_path):
    records = _project_with_task(tmp_path, ["c", "a", "gone", "b"])
    kept = task_images.in_task(tmp_path, [r for r in records if r.id != "gone"], 1, None)
    assert [r.id for r in kept] == ["c", "a", "b"]
    assert task_images.task_image_ids(tmp_path, 1) == {"c", "a", "gone", "b"}


def test_a_job_keeps_only_its_images_and_an_unknown_job_is_refused(tmp_path):
    records = _project_with_task(tmp_path, ["a", "b", "c", "d", "e"], job_size=2)
    assert [r.id for r in task_images.in_task(tmp_path, records, 1, 2)] == ["c", "d"]
    with pytest.raises(CodedError) as unknown:
        task_images.in_task(tmp_path, records, 1, 9)
    assert unknown.value.code == "job_not_found"


def test_task_of_names_the_task_of_each_asked_image(tmp_path):
    _project_with_task(tmp_path, ["a", "b"])
    assert task_images.task_of(tmp_path, {"a", "zzz"}) == {"a": {"id": 1, "name": "T"}}
