import uuid
from types import SimpleNamespace

import fiftyone as fo
import pytest

from activelabel.fiftyone_bridge.plugin.activelabel_annotate import labels

pytestmark = pytest.mark.integration


def test_the_labels_of_the_image_shown_are_offered_with_the_selected_ones_ticked(dataset):
    sample = dataset.first()
    ids = [d.id for d in sample.ground_truth.detections]
    selected = [{"sample_id": sample.id, "field": "ground_truth", "label_id": ids[1]}]
    found = labels.candidates(dataset, sample.id, selected)
    assert [f["label_id"] for f in found] == ids
    assert [f["ticked"] for f in found] == [False, True, False]
    assert "cat" in found[0]["text"] and "1" in found[0]["text"] and "2" in found[1]["text"]
    assert "10%" in found[0]["text"] and "20%" in found[0]["text"]


def test_outside_the_image_window_only_the_selected_labels_are_offered(dataset):
    sample = dataset.first()
    first = sample.ground_truth.detections[0].id
    found = labels.candidates(
        dataset, None, [{"sample_id": sample.id, "field": "ground_truth", "label_id": first}]
    )
    assert [f["label_id"] for f in found] == [first]
    assert (
        labels.candidates(dataset, None, [{"sample_id": sample.id, "field": "predictions", "label_id": "x"}])
        == []
    )


def test_a_polygon_is_offered_by_its_first_point(polygons):
    sample = polygons.first()
    found = labels.candidates(polygons, sample.id, [])
    assert len(found) == 1 and "30%" in found[0]["text"] and "40%" in found[0]["text"]


def test_a_polygon_is_deleted_and_restored_as_a_polygon(polygons):
    sample = polygons.first()
    pid = sample.ground_truth.polylines[0].id
    removed = labels.delete_labels(polygons, [(sample.id, pid)])
    sample.reload()
    assert sample.ground_truth.polylines == []
    assert labels.restore_labels(polygons, removed) == 1
    sample.reload()
    back = sample.ground_truth.polylines[0]
    assert back.id == pid and back.closed is True and back.label == "cat"


def test_a_restore_does_not_duplicate_a_label_that_is_there_again(dataset):
    sample = dataset.first()
    first = sample.ground_truth.detections[0].id
    removed = labels.delete_labels(dataset, [(sample.id, first)])
    assert labels.restore_labels(dataset, removed) == 1
    assert labels.restore_labels(dataset, removed) == 0
    sample.reload()
    assert len(sample.ground_truth.detections) == 3


def test_a_value_without_a_list_of_labels_is_left_alone(dataset):
    assert labels.label_list(fo.Classification(label="cat")) is None
    assert labels.corner(SimpleNamespace()) == (0, 0)


def test_accept_above_a_confidence_moves_the_labels_with_their_ids_and_without_score(predicted, boxes):
    sample = predicted.first()
    ids = [d.id for d in sample.predictions.detections]
    changes = labels.accept_predictions(predicted, [sample.id], min_score=0.5)
    sample.reload()
    assert boxes(sample, "ground_truth") == [("cat", None), ("cat", None), ("dog", None)]
    assert [d.id for d in sample.ground_truth.detections[1:]] == ids[:2]
    assert not any(d.has_field("activelabel_model") for d in sample.ground_truth.detections[1:])
    assert boxes(sample, "predictions") == [("dog", 0.2)]
    assert changes[0]["moved"] == ids[:2] and len(changes[0]["labels"]) == 2
    assert boxes(predicted.last(), "predictions") == [("cat", 0.9), ("dog", 0.5), ("dog", 0.2)]  # not chosen


def test_the_delete_dialog_offers_the_pre_annotations_too_and_deletes_them(predicted):
    sample = predicted.first()
    found = labels.candidates(predicted, sample.id, [])
    assert len(found) == 4 and "90%" in found[1]["text"]
    pre_id = sample.predictions.detections[2].id
    removed = labels.delete_labels(predicted, [(sample.id, pre_id)])
    assert removed[0]["field"] == "predictions"
    sample.reload()
    assert len(sample.predictions.detections) == 2
    assert labels.restore_labels(predicted, removed) == 1
    sample.reload()
    assert sample.predictions.detections[-1].id == pre_id


def test_a_classification_pre_annotation_is_accepted_and_undone(tmp_path):
    ds = fo.Dataset(f"test-activelabel-accept-{uuid.uuid4().hex[:8]}")
    try:
        ds.add_sample(
            fo.Sample(
                filepath=str(tmp_path / "c.png"),
                ground_truth=fo.Classification(label="dog"),
                predictions=fo.Classification(label="cat", confidence=0.7),
            )
        )
        sample = ds.first()
        changes = labels.accept_predictions(ds, [sample.id])
        sample.reload()
        assert (sample.ground_truth.label, sample.ground_truth.confidence) == ("cat", None)
        assert sample.predictions is None
        assert labels.restore_labels(ds, changes) == 1
        sample.reload()
        assert (sample.ground_truth.label, sample.predictions.label) == ("dog", "cat")
    finally:
        ds.delete()


def test_score_of_reads_a_missing_or_bad_confidence_as_zero():
    assert labels.score_of(SimpleNamespace(confidence=None)) == 0.0
    assert labels.score_of(SimpleNamespace(confidence=float("nan"))) == 0.0
    assert labels.score_of(SimpleNamespace(confidence=0.4)) == 0.4
    assert labels.predictions_in(None) == []
    assert labels.predictions_in(fo.Classification()) == []
