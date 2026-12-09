from types import SimpleNamespace

import pytest

from activelabel.fiftyone_bridge.plugin import activelabel_annotate as plugin

pytestmark = pytest.mark.integration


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


def test_register_adds_the_operators():
    registered = []
    plugin.register(SimpleNamespace(register=registered.append))
    assert registered == [
        plugin.DeleteLabels,
        plugin.RestoreLabels,
        plugin.AcceptPredictions,
        plugin.AcceptPredictionsInView,
    ]


def test_accept_the_selected_ones_and_discard_the_rest_then_undo(predicted, boxes):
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
