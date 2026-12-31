import dataclasses

import pytest

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.curation.evaluation import parts
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.workspace.tasks_store import ImageTask


def _version(project_dir, number, train, val, test, folds=None):
    data = {"version": number, "parts": {"train": train, "val": val, "test": test}, "folds": folds}
    write_json(project_dir / "datasets" / f"v{number}.json", data)


@pytest.fixture
def datasets(tmp_path):
    _version(tmp_path, 1, ["a", "b"], ["c"], ["d", "e"])
    _version(tmp_path, 2, ["d", "f"], ["g"], ["a", "c", "e", "h"])
    return DatasetStore(tmp_path)


def test_the_own_version_is_known_also_when_deleted(datasets):
    assert parts.own_version(datasets, {"dataset": 1}) == 1
    assert parts.own_version(datasets, {}) is None and parts.own_version(datasets, {"dataset": None}) is None
    datasets.delete(1)
    assert parts.own_version(datasets, {"dataset": 1}) == 1
    assert parts.part_ids(datasets, {"dataset": 1}, 1, "test", None) == (["d", "e"], 0)


def test_a_version_deleted_before_its_parts_were_kept_is_refused(datasets):
    (datasets.dir / "v1.json").unlink()  # deleted the old way: nothing kept
    for call in (parts.own_version, parts.learned_ids):
        with pytest.raises(CodedError) as caught:
            call(datasets, {"dataset": 1})
        assert (caught.value.code, caught.value.params) == ("evaluation_version_deleted", {"version": 1})


def test_the_images_the_model_learned_from_are_left_out_of_another_version(datasets):
    assert parts.learned_ids(datasets, {"dataset": 1}) == {"a", "b", "c"}
    assert parts.learned_ids(datasets, {}) == set()
    assert parts.part_ids(datasets, {"dataset": 1}, 2, "test", None) == (["e", "h"], 2)
    assert parts.part_ids(datasets, {}, 2, "test", None) == (["a", "c", "e", "h"], 0)  # public model
    datasets.delete(1)
    assert parts.part_ids(datasets, {"dataset": 1}, 2, "test", None) == (["e", "h"], 2)


def test_a_part_made_only_of_learned_images_is_refused(datasets):
    _version(datasets.project_dir, 3, ["x"], [], ["a", "b"])
    with pytest.raises(CodedError) as caught:
        parts.part_ids(datasets, {"dataset": 1}, 3, "test", None)
    assert (caught.value.code, caught.value.params) == (
        "evaluation_all_learned",
        {"version": 3, "part": "test"},
    )
    assert parts.part_ids(datasets, {"dataset": 1}, 3, "val", None) == ([], 0)  # empty stays empty


def test_another_version_that_does_not_exist_is_not_found(datasets):
    datasets.delete(2)
    with pytest.raises(DatasetNotFound):
        parts.part_ids(datasets, {"dataset": 1}, 2, "test", None)


def test_4204_a_task_is_evaluated_without_the_images_the_model_learned_from(datasets):
    task = ImageTask(id=3, name="Field", created="", job_size=None, images=["a", "x", "c", "y"])
    assert parts.task_ids(datasets, {"dataset": 1}, task) == (["x", "y"], 2)
    assert parts.task_ids(datasets, {}, task) == (["a", "x", "c", "y"], 0)  # public model
    empty = dataclasses.replace(task, images=[])
    assert parts.task_ids(datasets, {"dataset": 1}, empty) == ([], 0)
    learned = dataclasses.replace(task, images=["a", "b"])
    with pytest.raises(CodedError) as caught:
        parts.task_ids(datasets, {"dataset": 1}, learned)
    assert (caught.value.code, caught.value.params) == ("evaluation_task_all_learned", {"task": "Field"})
