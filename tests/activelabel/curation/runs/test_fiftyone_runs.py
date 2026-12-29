import uuid

import fiftyone as fo
import pytest

from activelabel.curation.runs import fiftyone_runs
from activelabel.curation.similarity import fiftyone as similarity_fiftyone

pytestmark = pytest.mark.integration


@pytest.fixture
def dataset(tmp_path):
    ds = fo.Dataset(f"test-runs-{uuid.uuid4().hex[:8]}")
    ds.add_samples([fo.Sample(filepath=str(tmp_path / f"{k}.png"), image_id=f"i{k}") for k in range(4)])
    yield ds
    ds.delete()


def publish_map(dataset):
    ids = ["i0", "i1", "i2", "i3"]
    points = {"ids": ids, "xy": [[k / 10, 1 - k / 10] for k in range(4)], "group": [0, 0, 1, 1]}
    similarity_fiftyone.publish(dataset, {"points": points})


def test_record_creates_a_custom_run_with_the_parameters(dataset):
    key = fiftyone_runs.record(dataset, "uniqueness", field="uniqueness", images=4)
    assert key == fiftyone_runs.RUN_KEYS["uniqueness"]
    assert dataset.list_runs() == [key]
    config = dataset.get_run_info(key).config.serialize()
    assert config["analysis"] == "uniqueness" and config["images"] == 4 and config["field"] == "uniqueness"
    assert config["recorded"]


def test_recording_again_replaces_the_run(dataset):
    fiftyone_runs.record(dataset, "clustering", groups=2)
    fiftyone_runs.record(dataset, "clustering", groups=5)
    key = fiftyone_runs.RUN_KEYS["clustering"]
    assert dataset.list_runs() == [key]
    assert dataset.get_run_info(key).config.serialize()["groups"] == 5


def test_listing_shows_custom_and_brain_runs(dataset):
    publish_map(dataset)
    fiftyone_runs.record(dataset, "mistakenness", model=1, images=4)
    runs = fiftyone_runs.listing(dataset)
    by_key = {run["key"]: run for run in runs}
    ours = by_key[fiftyone_runs.RUN_KEYS["mistakenness"]]
    assert ours["type"] == "run" and ours["ours"] is True and ours["timestamp"]
    assert ours["config"]["model"] == 1
    brain = by_key[similarity_fiftyone.BRAIN_KEY]
    assert brain["type"] == "brain" and brain["ours"] is False and brain["timestamp"]
    assert brain["config"]
    assert [run["type"] for run in runs] == ["brain", "run"]


def test_listing_an_empty_dataset(dataset):
    assert fiftyone_runs.listing(dataset) == []


def test_delete_removes_only_our_runs(dataset):
    publish_map(dataset)
    key = fiftyone_runs.record(dataset, "uniqueness", images=4)
    assert fiftyone_runs.delete(dataset, key) is True
    assert dataset.list_runs() == []
    assert fiftyone_runs.delete(dataset, key) is False  # already gone
    assert fiftyone_runs.delete(dataset, similarity_fiftyone.BRAIN_KEY) is False
    assert similarity_fiftyone.BRAIN_KEY in dataset.list_brain_runs()
    assert fiftyone_runs.delete(dataset, "unknown") is False


def test_an_analysis_with_one_run_per_model_has_a_key_with_a_suffix(dataset):
    first = fiftyone_runs.record(dataset, "evaluation", suffix="_m1", model=1, images=4)
    second = fiftyone_runs.record(dataset, "evaluation", suffix="_m2", model=2, images=4)
    assert (first, second) == ("activelabel_evaluation_m1", "activelabel_evaluation_m2")
    assert sorted(dataset.list_runs()) == [first, second]
    ours = {run["key"]: run["ours"] for run in fiftyone_runs.listing(dataset)}
    assert ours == {first: True, second: True}
    assert fiftyone_runs.delete(dataset, first) and dataset.list_runs() == [second]


def test_which_keys_are_ours():
    assert fiftyone_runs.is_ours("activelabel_uniqueness")
    assert fiftyone_runs.is_ours("activelabel_evaluation_m12")
    assert not fiftyone_runs.is_ours("eval_m1") and not fiftyone_runs.is_ours("activelabel_evaluations")


def test_deleting_a_run_removes_its_fields_and_saved_view(dataset):
    dataset.set_values("text_search", {"i0": 0.9, "i1": 0.1}, key_field="image_id")
    dataset.save_view(fiftyone_runs.VIEWS["text_search"], dataset.limit(1))
    dataset.set_values("uniqueness", {"i0": 0.5}, key_field="image_id")
    key = fiftyone_runs.record(dataset, "text_search", query="dog", field="text_search", images=2)
    fiftyone_runs.record(dataset, "uniqueness", field="uniqueness", images=1)

    assert fiftyone_runs.delete(dataset, key) is True

    assert not dataset.has_sample_field("text_search")
    assert not dataset.has_saved_view(fiftyone_runs.VIEWS["text_search"])
    assert dataset.has_sample_field("uniqueness")  # another run's field stays


def test_deleting_an_evaluation_run_removes_the_evaluation_its_fields_and_view(dataset):
    dataset.set_values("eval_m3_pred", {"i0": 1.0}, key_field="image_id")
    dataset.set_values("eval_m3_errors", {"i0": 0.2}, key_field="image_id")
    dataset.save_view(fiftyone_runs.EVALUATION_VIEW.format(3), dataset.limit(1))
    key = fiftyone_runs.record(
        dataset, "evaluation", suffix="_m3", model=3, eval_key="eval_m3", fields=["eval_m3_pred"]
    )

    assert fiftyone_runs.delete(dataset, key) is True

    assert not dataset.has_sample_field("eval_m3_pred")
    assert not dataset.has_sample_field("eval_m3_errors")
    assert not dataset.has_saved_view("evaluation m3")


def test_what_a_run_wrote_comes_from_its_parameters():
    assert fiftyone_runs.written_by({"analysis": "uniqueness", "field": "uniqueness"}) == (
        ["uniqueness"],
        "",
        "",
    )
    fields, eval_key, view = fiftyone_runs.written_by(
        {"analysis": "evaluation", "model": 2, "eval_key": "eval_m2", "fields": ["eval_m2"]}
    )
    assert fields == ["eval_m2", "eval_m2_tp", "eval_m2_fp", "eval_m2_fn", "eval_m2_errors"]
    assert (eval_key, view) == ("eval_m2", "evaluation m2")
    assert fiftyone_runs.written_by({"analysis": "zero_shot"}) == ([], "", "curation - zero-shot")
