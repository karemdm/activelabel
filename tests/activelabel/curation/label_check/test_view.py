import uuid

import fiftyone as fo
import pytest

from activelabel.curation.label_check import check as label_check
from activelabel.curation.label_check import view as label_check_view
from activelabel.fiftyone_bridge import fields
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


class Stub:
    """Only the task of a project, which is all ``write`` reads."""

    def __init__(self, task):
        self.task = task
        self.id = 1


def make_dataset(task, truth):
    dataset = fo.Dataset(f"test-check-view-{uuid.uuid4().hex[:8]}")
    samples = []
    for i, labels in truth.items():
        sample = fo.Sample(filepath=f"/{i}.png", image_id=i)
        sample[fields.GROUND_TRUTH] = fields.fo_label(task, labels)
        samples.append(sample)
    dataset.add_samples(samples)
    return dataset


def test_without_fiftyone_nothing_is_written_and_nothing_fails(monkeypatch):
    monkeypatch.setattr(label_check_view.optional, "FIFTYONE", False)
    assert label_check_view.publish(None, None, None, {}, {}, model=1) == ""


@pytest.mark.integration
def test_the_predictions_and_the_numbers_are_written_next_to_the_ground_truth():
    truth = {"i0": [Label("a")], "i1": [Label("a")], "i2": [Label("b")]}
    logits = {"i0": [4.0, 0.0], "i1": [0.0, 4.0], "i2": [0.0, 3.0]}
    rows = label_check.score(Task.CLASSIFICATION, truth, {}, logits, ["a", "b"])
    predictions = {"i0": [Label("a", score=0.9)], "i1": [Label("b", score=0.9)], "i2": []}
    dataset = make_dataset(Task.CLASSIFICATION, truth)
    try:
        label_check_view.write(dataset, Stub(Task.CLASSIFICATION), predictions, rows)
        assert dataset.exists(label_check_view.PRED_FIELD).count() == 2  # none for an image without labels
        by_id = dict(zip(dataset.values("image_id"), dataset.values("label_issue"), strict=True))
        assert by_id == {"i0": False, "i1": True, "i2": False}
        assert min(dataset.values("hardness")) > 0
        label_check_view.write(
            dataset, Stub(Task.CLASSIFICATION), {}, {"i0": {**rows["i0"], "hardness": None}}
        )
        assert not dataset.has_sample_field(label_check_view.PRED_FIELD)  # the previous check is replaced
        assert dataset.exists("mistakenness").count() == 1 and not dataset.has_sample_field("hardness")
    finally:
        dataset.delete()


@pytest.mark.integration
def test_objects_get_their_counts():
    truth = {"i0": [Label("car", bbox=[0.1, 0.1, 0.3, 0.3])]}
    predictions = {"i0": [Label("car", bbox=[0.6, 0.6, 0.3, 0.3], score=0.99)]}
    rows = label_check.score(Task.DETECTION, truth, predictions)
    dataset = make_dataset(Task.DETECTION, truth)
    try:
        label_check_view.write(dataset, Stub(Task.DETECTION), predictions, rows)
        sample = dataset.first()
        assert (sample["possible_missing"], sample["possible_spurious"]) == (1, 1)
    finally:
        dataset.delete()
