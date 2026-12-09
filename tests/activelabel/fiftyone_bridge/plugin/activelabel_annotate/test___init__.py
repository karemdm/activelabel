import uuid
from types import SimpleNamespace

import fiftyone as fo
import pytest

from activelabel.fiftyone_bridge.plugin import activelabel_annotate as plugin

pytestmark = pytest.mark.integration


@pytest.fixture
def dataset(tmp_path):
    ds = fo.Dataset(f"test-activelabel-delete-{uuid.uuid4().hex[:8]}")
    boxes = [
        fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.2, 0.2]),
        fo.Detection(label="cat", bounding_box=[0.5, 0.5, 0.2, 0.2]),
        fo.Detection(label="dog", bounding_box=[0.7, 0.1, 0.1, 0.1]),
    ]
    ds.add_sample(fo.Sample(filepath=str(tmp_path / "a.png"), ground_truth=fo.Detections(detections=boxes)))
    yield ds
    ds.delete()


@pytest.fixture
def polygons(tmp_path):
    ds = fo.Dataset(f"test-activelabel-delete-{uuid.uuid4().hex[:8]}")
    poly = fo.Polyline(label="cat", points=[[(0.3, 0.4), (0.5, 0.4), (0.4, 0.6)]], closed=True, filled=True)
    ds.add_sample(fo.Sample(filepath=str(tmp_path / "b.png"), ground_truth=fo.Polylines(polylines=[poly])))
    yield ds
    ds.delete()


class Store:
    def __init__(self):
        self.data = {}

    def get(self, key):
        return self.data.get(key)

    def set(self, key, value):
        self.data[key] = value

    def delete(self, key):
        return self.data.pop(key, None) is not None


class Ops:
    def __init__(self):
        self.calls = []

    def notify(self, message, variant="info"):
        self.calls.append((variant, message))


class Triggers(list):
    def __call__(self, uri, params=None):
        self.append(uri)


def context(dataset, params=None, current=None, selected=None, store=None):
    shared = store or Store()
    return SimpleNamespace(
        dataset=dataset,
        view=dataset.view(),
        params=params or {},
        current_sample=current,
        selected_labels=selected or [],
        ops=Ops(),
        trigger=Triggers(),
        store=lambda name: shared,
        shared=shared,
    )


def test_the_texts_are_in_one_language(monkeypatch):
    monkeypatch.delenv("ACTIVELABEL_LANG", raising=False)
    assert plugin.say("delete") == "Delete labels"  # English, as the app, when the variable is not set
    monkeypatch.setenv("ACTIVELABEL_LANG", "pt")
    assert plugin.say("delete") == "Apagar rótulos"
    monkeypatch.setenv("ACTIVELABEL_LANG", "en")
    assert plugin.say("delete") == "Delete labels"
    assert set(plugin.TEXT["pt"]) == set(plugin.TEXT["en"])


def test_the_labels_of_the_image_shown_are_offered_with_the_selected_ones_ticked(dataset):
    sample = dataset.first()
    ids = [d.id for d in sample.ground_truth.detections]
    selected = [{"sample_id": sample.id, "field": "ground_truth", "label_id": ids[1]}]
    found = plugin.candidates(dataset, sample.id, selected)
    assert [f["label_id"] for f in found] == ids
    assert [f["ticked"] for f in found] == [False, True, False]
    assert "cat" in found[0]["text"] and "1" in found[0]["text"] and "2" in found[1]["text"]
    assert "10%" in found[0]["text"] and "20%" in found[0]["text"]


def test_outside_the_image_window_only_the_selected_labels_are_offered(dataset):
    sample = dataset.first()
    first = sample.ground_truth.detections[0].id
    found = plugin.candidates(
        dataset, None, [{"sample_id": sample.id, "field": "ground_truth", "label_id": first}]
    )
    assert [f["label_id"] for f in found] == [first]
    assert (
        plugin.candidates(dataset, None, [{"sample_id": sample.id, "field": "predictions", "label_id": "x"}])
        == []
    )


def test_a_polygon_is_offered_by_its_first_point(polygons):
    sample = polygons.first()
    found = plugin.candidates(polygons, sample.id, [])
    assert len(found) == 1 and "30%" in found[0]["text"] and "40%" in found[0]["text"]


def test_several_labels_are_deleted_at_once_and_the_undo_puts_them_back(dataset):
    sample = dataset.first()
    ids = [d.id for d in sample.ground_truth.detections]
    params = {
        f"label_{sample.id}_{ids[0]}": True,
        f"label_{sample.id}_{ids[2]}": True,
        f"label_{sample.id}_{ids[1]}": False,
    }
    ctx = context(dataset, params, current=sample.id)
    assert plugin.DeleteLabels().execute(ctx) == {"deleted": 2}
    sample.reload()
    assert [d.id for d in sample.ground_truth.detections] == [ids[1]]
    assert ctx.ops.calls[0][0] == "success"
    assert ctx.trigger == [plugin.RELOAD_PAGE]  # the App reads the images again
    undo = context(dataset, store=ctx.shared)
    assert plugin.RestoreLabels().execute(undo) == {"restored": 2}
    sample.reload()
    assert sorted(d.id for d in sample.ground_truth.detections) == sorted(ids)
    assert ctx.shared.get(plugin.UNDO_KEY) is None


def test_a_polygon_is_deleted_and_restored_as_a_polygon(polygons):
    sample = polygons.first()
    pid = sample.ground_truth.polylines[0].id
    removed = plugin.delete_labels(polygons, [(sample.id, pid)])
    sample.reload()
    assert sample.ground_truth.polylines == []
    assert plugin.restore_labels(polygons, removed) == 1
    sample.reload()
    back = sample.ground_truth.polylines[0]
    assert back.id == pid and back.closed is True and back.label == "cat"


def test_a_restore_does_not_duplicate_a_label_that_is_there_again(dataset):
    sample = dataset.first()
    first = sample.ground_truth.detections[0].id
    removed = plugin.delete_labels(dataset, [(sample.id, first)])
    assert plugin.restore_labels(dataset, removed) == 1
    assert plugin.restore_labels(dataset, removed) == 0
    sample.reload()
    assert len(sample.ground_truth.detections) == 3


def test_nothing_ticked_deletes_nothing(dataset):
    ctx = context(dataset, {"label_a_b": False}, current=dataset.first().id)
    assert plugin.DeleteLabels().execute(ctx) == {"deleted": 0}
    assert ctx.shared.get(plugin.UNDO_KEY) is None


def test_the_dialogs(dataset):
    sample = dataset.first()
    dialog = plugin.DeleteLabels().resolve_input(context(dataset, current=sample.id))
    names = [name for name in dialog.type.properties if name.startswith(plugin.PICK_PREFIX)]
    assert len(names) == 3
    empty = plugin.DeleteLabels().resolve_input(context(dataset))
    assert "notice" in empty.type.properties
    assert plugin.RestoreLabels().resolve_placement(context(dataset)) is None
    store = Store()
    store.set(plugin.UNDO_KEY, [{"sample_id": sample.id, "kind": "Detections", "labels": [{}]}])
    assert plugin.RestoreLabels().resolve_placement(context(dataset, store=store)) is not None
    assert plugin.DeleteLabels().resolve_placement(context(dataset)) is not None
    assert plugin.RestoreLabels().resolve_input(context(dataset, store=store)) is not None


def test_a_value_without_a_list_of_labels_is_left_alone(dataset):
    assert plugin.label_list(fo.Classification(label="cat")) is None
    assert plugin.corner(SimpleNamespace()) == (0, 0)


def test_register_adds_the_operators():
    registered = []
    plugin.register(SimpleNamespace(register=registered.append))
    assert registered == [
        plugin.DeleteLabels,
        plugin.RestoreLabels,
        plugin.AcceptPredictions,
        plugin.AcceptPredictionsInView,
    ]


# -- pre-annotations (#701) -------------------------------------------------------------
@pytest.fixture
def predicted(tmp_path):
    """Two images: one ground-truth box each, and pre-annotations of 0.9, 0.5 and 0.2 (with a model)."""
    ds = fo.Dataset(f"test-activelabel-accept-{uuid.uuid4().hex[:8]}")
    samples = []
    for k in range(2):
        truth = fo.Detections(detections=[fo.Detection(label="cat", bounding_box=[0.0, 0.0, 0.1, 0.1])])
        pre = fo.Detections(
            detections=[
                fo.Detection(
                    label="cat", bounding_box=[0.1, 0.1, 0.2, 0.2], confidence=0.9, activelabel_model="m1"
                ),
                fo.Detection(
                    label="dog", bounding_box=[0.5, 0.5, 0.2, 0.2], confidence=0.5, activelabel_model="m1"
                ),
                fo.Detection(
                    label="dog", bounding_box=[0.7, 0.1, 0.1, 0.1], confidence=0.2, activelabel_model="m1"
                ),
            ]
        )
        samples.append(fo.Sample(filepath=str(tmp_path / f"p{k}.png"), ground_truth=truth, predictions=pre))
    ds.add_samples(samples)
    yield ds
    ds.delete()


def boxes(sample, name):
    value = sample[name]
    return [] if value is None else [(d.label, d.confidence) for d in value.detections]


def test_accept_above_a_confidence_moves_the_labels_with_their_ids_and_without_score(predicted):
    sample = predicted.first()
    ids = [d.id for d in sample.predictions.detections]
    changes = plugin.accept_predictions(predicted, [sample.id], min_score=0.5)
    sample.reload()
    assert boxes(sample, "ground_truth") == [("cat", None), ("cat", None), ("dog", None)]
    assert [d.id for d in sample.ground_truth.detections[1:]] == ids[:2]
    assert not any(d.has_field("activelabel_model") for d in sample.ground_truth.detections[1:])
    assert boxes(sample, "predictions") == [("dog", 0.2)]
    assert changes[0]["moved"] == ids[:2] and len(changes[0]["labels"]) == 2
    assert boxes(predicted.last(), "predictions") == [("cat", 0.9), ("dog", 0.5), ("dog", 0.2)]  # not chosen


def test_accept_the_selected_ones_and_discard_the_rest_then_undo(predicted):
    sample = predicted.first()
    ids = [d.id for d in sample.predictions.detections]
    selected = [{"sample_id": sample.id, "field": "predictions", "label_id": ids[1]}]
    ctx = context(predicted, {"discard_rest": True}, current=sample.id, selected=selected)
    assert plugin.scopes(ctx) == ["selected", "image", "view"]
    assert plugin.AcceptPredictions().execute(ctx) == {"accepted": 1, "discarded": 2}
    sample.reload()
    assert boxes(sample, "ground_truth") == [("cat", None), ("dog", None)]
    assert boxes(sample, "predictions") == []
    assert ctx.trigger == [plugin.RELOAD_PAGE]
    assert ctx.shared.get(plugin.MIN_SCORE_KEY) == 0.0
    assert plugin.RestoreLabels().resolve_placement(context(predicted, store=ctx.shared)) is not None
    undo = context(predicted, store=ctx.shared)
    assert "notice" in plugin.RestoreLabels().resolve_input(undo).type.properties
    assert plugin.RestoreLabels().execute(undo) == {"restored": 3}
    sample.reload()
    assert boxes(sample, "ground_truth") == [("cat", None)]
    assert sorted(d.id for d in sample.predictions.detections) == sorted(ids)
    assert sample.predictions.detections[0]["activelabel_model"] == "m1"


def test_accept_in_the_whole_view_remembers_the_confidence(predicted):
    ctx = context(predicted, {"scope": "view", "min_score": 0.8})
    assert plugin.AcceptPredictionsInView().execute(ctx) == {"accepted": 2, "discarded": 0}
    assert all(len(s.ground_truth.detections) == 2 for s in predicted)
    again = context(predicted, store=ctx.shared)
    assert plugin.accept_params(again) == ("view", 0.8, False)
    nothing = context(predicted, {"min_score": 0.95})
    assert plugin.AcceptPredictionsInView().execute(nothing) == {"accepted": 0, "discarded": 0}


def test_the_accept_dialog_counts_what_will_be_accepted(predicted):
    sample = predicted.first()
    params = {"scope": "image", "min_score": 0.5, "discard_rest": True}
    dialog = plugin.AcceptPredictions().resolve_input(context(predicted, params, current=sample.id))
    props = dialog.type.properties
    assert {"scope", "min_score", "discard_rest", "preview"} <= set(props)
    assert "2" in props["preview"].view.label and "1" in props["preview"].view.label
    assert plugin.count_chosen(predicted, list(predicted.values("id")), None, 0.0) == (6, 6)
    assert plugin.AcceptPredictions().resolve_placement(context(predicted)) is not None
    assert plugin.AcceptPredictionsInView().resolve_placement(context(predicted)) is not None


def test_no_prediction_field_means_no_button_and_a_notice(dataset):
    assert plugin.AcceptPredictions().resolve_placement(context(dataset)) is None
    assert "notice" in plugin.AcceptPredictions().resolve_input(context(dataset)).type.properties
    assert plugin.accept_predictions(dataset, [dataset.first().id]) == []
    assert plugin.count_chosen(dataset, [dataset.first().id], None, 0.0) == (0, 0)


def test_the_delete_dialog_offers_the_pre_annotations_too_and_deletes_them(predicted):
    sample = predicted.first()
    found = plugin.candidates(predicted, sample.id, [])
    assert len(found) == 4 and "90%" in found[1]["text"]
    pre_id = sample.predictions.detections[2].id
    removed = plugin.delete_labels(predicted, [(sample.id, pre_id)])
    assert removed[0]["field"] == "predictions"
    sample.reload()
    assert len(sample.predictions.detections) == 2
    assert plugin.restore_labels(predicted, removed) == 1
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
        changes = plugin.accept_predictions(ds, [sample.id])
        sample.reload()
        assert (sample.ground_truth.label, sample.ground_truth.confidence) == ("cat", None)
        assert sample.predictions is None
        assert plugin.restore_labels(ds, changes) == 1
        sample.reload()
        assert (sample.ground_truth.label, sample.predictions.label) == ("dog", "cat")
    finally:
        ds.delete()


def test_score_of_reads_a_missing_or_bad_confidence_as_zero():
    assert plugin.score_of(SimpleNamespace(confidence=None)) == 0.0
    assert plugin.score_of(SimpleNamespace(confidence=float("nan"))) == 0.0
    assert plugin.score_of(SimpleNamespace(confidence=0.4)) == 0.4
    assert plugin.predictions_in(None) == []
    assert plugin.predictions_in(fo.Classification()) == []
