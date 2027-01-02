import uuid
from functools import partial

import fiftyone as fo
import fiftyone.brain as fob
import numpy as np
import pytest

from activelabel.curation.label_check import check as label_check
from activelabel.curation.label_check import scores as ls
from activelabel.fiftyone_bridge import fields
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


def box(name, x, y=0.1, score=None):
    return Label(name, bbox=[x, y, 0.3, 0.3], score=score)


def truth_of(*names):
    return {f"i{k}": [Label(name)] for k, name in enumerate(names)}


# -- classification ----------------------------------------------------------------------------------


def test_a_classification_with_logits_gives_every_number():
    truth = truth_of("a", "a", "b", "b")
    logits = {"i0": [4.0, 0.0], "i1": [0.0, 4.0], "i2": [0.1, 0.0], "i3": [0.0, 3.0]}
    rows = label_check.score(Task.CLASSIFICATION, truth, {}, logits, ["a", "b"])
    assert set(rows) == {"i0", "i1", "i2", "i3"}
    assert rows["i1"]["mistakenness"] > rows["i0"]["mistakenness"]
    assert rows["i2"]["hardness"] > rows["i1"]["hardness"]  # unsure is harder than sure
    assert all(r["missing"] == 0 and r["spurious"] == 0 for r in rows.values())
    assert rows["i1"]["issue"] is True and rows["i1"]["suggested"] == "b"
    expected = float(ls.softmax(np.array([[0.0, 4.0]]))[0, 1])
    assert rows["i1"]["confidence"] == pytest.approx(expected, abs=1e-4)
    assert rows["i1"]["own"] == pytest.approx(1 - expected, abs=1e-4)  # the share of its labeled class
    assert rows["i0"]["issue"] is False and rows["i0"]["suggested"] is None  # the likeliest class is its own


def test_a_classification_with_labels_only_has_no_hardness_or_issue():
    truth = truth_of("a", "a", "b")
    predictions = {
        "i0": [Label("a", score=0.95)],
        "i1": [Label("b", score=0.95)],
        "i2": [Label("b", score=0.9)],
    }
    rows = label_check.score(Task.CLASSIFICATION, truth, predictions)
    assert rows["i1"]["mistakenness"] > rows["i0"]["mistakenness"]
    assert rows["i1"]["mistakenness"] > rows["i2"]["mistakenness"]
    assert all(r["hardness"] is None and r["issue"] is None and r["suggested"] is None for r in rows.values())


def test_images_without_a_prediction_or_a_label_are_left_out():
    truth = truth_of("a", "a")
    predictions = {"i0": [Label("a", score=0.9)], "i1": [], "i9": [Label("a", score=0.9)]}
    assert set(label_check.score(Task.CLASSIFICATION, truth, predictions)) == {"i0"}
    assert label_check.score(Task.CLASSIFICATION, truth, {}) == {}
    assert label_check.score(Task.CLASSIFICATION, truth, {}, {"i7": [1.0, 0.0]}, ["a", "b"]) == {}


def test_a_best_class_the_project_no_longer_has_is_left_out():
    truth = truth_of("a", "a", "a")
    logits = {"i0": [0.0, 5.0], "i1": [5.0, 0.0], "i2": [5.0, 0.0]}
    rows = label_check.score(Task.CLASSIFICATION, truth, {}, logits, ["a", None])
    assert set(rows) == {"i1", "i2"}


def test_a_label_the_model_does_not_have_is_a_sure_disagreement_that_is_never_flagged():
    truth = truth_of("a", "a", "z")
    logits = {"i0": [5.0, 0.0], "i1": [5.0, 0.0], "i2": [5.0, 0.0]}
    rows = label_check.score(Task.CLASSIFICATION, truth, {}, logits, ["a", "b"])
    assert rows["i2"]["mistakenness"] > 0.95 and rows["i2"]["issue"] is False


def test_swapped_labels_are_found_and_their_class_suggested():
    rng = np.random.default_rng(0)
    names = ["a", "b", "c"]
    real = np.repeat(np.arange(3), 60)
    logits = rng.normal(size=(len(real), 3))
    logits[np.arange(len(real)), real] += 6.0
    given = real.copy()
    swapped = rng.choice(len(real), size=18, replace=False)  # 10 % of the images
    given[swapped] = (real[swapped] + 1) % 3
    truth = {f"i{k}": [Label(names[g])] for k, g in enumerate(given)}
    rows = label_check.score(
        Task.CLASSIFICATION, truth, {}, {f"i{k}": list(v) for k, v in enumerate(logits)}, names
    )
    found = {int(i[1:]) for i, r in rows.items() if r["issue"]}
    assert len(found & set(swapped.tolist())) >= 15 and len(found - set(swapped.tolist())) <= 5
    assert all(rows[f"i{k}"]["suggested"] == names[real[k]] for k in found & set(swapped.tolist()))


def _logits_following(rng, real, given, classes, memorised):
    """Logits that point at ``classes``; for a share ``memorised`` of the images, at the given label."""
    logits = rng.normal(size=(len(real), 3))
    logits[np.arange(len(real)), classes] += 5.0
    learnt = rng.random(len(real)) < memorised  # the images whose given label the model learnt
    logits[learnt] = rng.normal(size=(int(learnt.sum()), 3))
    logits[np.where(learnt)[0], given[learnt]] += 5.0
    return {f"i{k}": list(v) for k, v in enumerate(logits)}


def _swapped_found(truth, names, swapped, logits):
    """How many of the ``swapped`` images the label check flags."""
    rows = label_check.score(Task.CLASSIFICATION, truth, {}, logits, names)
    return len({int(i[1:]) for i, r in rows.items() if r["issue"]} & set(swapped.tolist()))


def test_out_of_fold_scores_find_more_swapped_labels_than_in_sample_ones():
    """A model that learnt the labels it is asked about hides their errors; one that did not shows them."""
    rng = np.random.default_rng(3)
    names = ["a", "b", "c"]
    real = np.repeat(np.arange(3), 100)
    given = real.copy()
    swapped = rng.choice(len(real), size=30, replace=False)  # 10 % of the images
    given[swapped] = (real[swapped] + 1) % 3
    truth = {f"i{k}": [Label(names[g])] for k, g in enumerate(given)}

    found = partial(_swapped_found, truth, names, swapped)
    in_sample = found(_logits_following(rng, real, given, real, 0.8))
    out_of_fold = found(_logits_following(rng, real, given, real, 0.0))
    assert out_of_fold > in_sample and out_of_fold >= 25


# -- objects -----------------------------------------------------------------------------------------


def test_objects_give_the_counts_and_the_flagged_ones():
    truth = {"i0": [box("car", 0.1)], "i1": [box("car", 0.1)], "i2": [box("car", 0.1), box("dog", 0.6)]}
    predictions = {
        "i0": [box("car", 0.1, score=0.9), box("car", 0.6, y=0.6, score=0.99)],  # a car the labels lack
        "i1": [box("dog", 0.1, score=0.9)],  # the wrong class
        "i2": [box("car", 0.1, score=0.9)],  # the model does not see the dog label
        "i3": [box("car", 0.1, score=0.9)],  # not labeled: left out
    }
    rows = label_check.score(Task.DETECTION, truth, predictions)
    assert set(rows) == {"i0", "i1", "i2"}
    assert rows["i0"]["missing"] == 1 and rows["i1"]["wrong_class"] == 1 and rows["i2"]["spurious"] == 1
    assert rows["i1"]["objects"][0]["predicted"] == "dog"
    assert all(r["hardness"] is None for r in rows.values())


def test_an_image_the_model_found_nothing_in_has_all_its_labels_spurious():
    rows = label_check.score(Task.DETECTION, {"i0": [box("car", 0.1)]}, {"i0": []})
    assert rows["i0"]["spurious"] == 1


# -- equivalence with FiftyOne Brain (the cases it covers) ---------------------------------------------


def brain(task, truth, predictions, logits=None, classes=None):
    """Brain's numbers for the same labels: image id to ``(mistakenness, missing, spurious, hardness)``."""
    dataset = fo.Dataset(f"test-brain-{uuid.uuid4().hex[:8]}")
    try:
        samples = []
        for i, labels in truth.items():
            sample = fo.Sample(filepath=f"/{i}.png", image_id=i)
            sample[fields.GROUND_TRUTH] = fields.fo_label(task, labels)
            if logits is not None:
                best = int(np.argmax(logits[i]))
                exp = np.exp(np.asarray(logits[i]) - max(logits[i]))
                sample["pred"] = fo.Classification(
                    label=classes[best], confidence=float(exp[best] / exp.sum()), logits=np.asarray(logits[i])
                )
            else:
                sample["pred"] = fields.fo_label(task, predictions[i])
            samples.append(sample)
        dataset.add_samples(samples)
        view = dataset.exists("pred").exists(fields.GROUND_TRUTH)
        fob.compute_mistakenness(
            view,
            "pred",
            label_field=fields.GROUND_TRUTH,
            use_logits=logits is not None,
            progress=False,
        )
        if logits is not None:
            fob.compute_hardness(view, "pred", hardness_field="hardness", progress=False)
        out = {}
        for sample in view:
            out[sample.image_id] = (
                sample["mistakenness"],
                sample["possible_missing"] if task is not Task.CLASSIFICATION else 0,
                sample["possible_spurious"] if task is not Task.CLASSIFICATION else 0,
                sample["hardness"] if logits is not None else None,
            )
        return out
    finally:
        dataset.delete()


@pytest.mark.integration
def test_classification_with_logits_equals_the_brain():
    truth = truth_of("a", "a", "b", "b", "c", "a")
    logits = {
        "i0": [4.0, 0.0, 0.0],
        "i1": [0.0, 4.0, 1.0],
        "i2": [0.1, 0.0, 0.2],
        "i3": [0.0, 3.0, 0.0],
        "i4": [2.0, 1.0, 0.5],
        "i5": [1.0, 1.0, 1.0],
    }
    ours = label_check.score(Task.CLASSIFICATION, truth, {}, logits, ["a", "b", "c"])
    for image_id, (mistakenness, _, _, hardness) in brain(
        Task.CLASSIFICATION, truth, {}, logits, ["a", "b", "c"]
    ).items():
        assert ours[image_id]["mistakenness"] == pytest.approx(mistakenness, abs=1e-5)
        assert ours[image_id]["hardness"] == pytest.approx(hardness, abs=1e-5)


@pytest.mark.integration
def test_classification_with_confidences_equals_the_brain():
    truth = truth_of("a", "a", "b", "b")
    predictions = {
        "i0": [Label("a", score=0.95)],
        "i1": [Label("b", score=0.95)],
        "i2": [Label("b", score=0.6)],
        "i3": [Label("a", score=0.3)],
    }
    ours = label_check.score(Task.CLASSIFICATION, truth, predictions)
    for image_id, (mistakenness, *_) in brain(Task.CLASSIFICATION, truth, predictions).items():
        assert ours[image_id]["mistakenness"] == pytest.approx(mistakenness, abs=1e-5)


@pytest.mark.integration
def test_objects_equal_the_brain():
    truth = {
        "i0": [box("car", 0.1)],
        "i1": [box("car", 0.1)],
        "i2": [box("car", 0.1), box("dog", 0.6)],
        "i3": [box("car", 0.1), box("car", 0.6, y=0.6)],
        "i4": [box("car", 0.1)],
    }
    predictions = {
        "i0": [box("car", 0.1, score=0.9), box("car", 0.6, y=0.6, score=0.99)],  # a car the labels lack
        "i1": [box("dog", 0.1, score=0.8)],  # the wrong class
        "i2": [box("car", 0.1, score=0.9)],  # the model does not see the dog label
        "i3": [box("car", 0.1, score=0.7), box("car", 0.6, y=0.6, score=0.9)],  # both agree
        "i4": [
            box("car", 0.1, score=0.9),
            box("car", 0.6, y=0.6, score=0.9),
        ],  # a doubtful extra: not missing
    }
    ours = label_check.score(Task.DETECTION, truth, predictions)
    for image_id, (mistakenness, missing, spurious, _) in brain(Task.DETECTION, truth, predictions).items():
        assert ours[image_id]["mistakenness"] == pytest.approx(mistakenness, abs=1e-5)
        assert (ours[image_id]["missing"], ours[image_id]["spurious"]) == (missing, spurious)


@pytest.mark.parametrize(
    ("row", "expected"),
    [
        ({"mistakenness": 0.5}, True),
        ({"mistakenness": 0.49}, False),
        ({"mistakenness": 0.1, "issue": True}, True),
        ({"missing": 1}, True),
        ({"spurious": 2}, True),
        ({}, False),
        (None, False),
    ],
)
def test_a_row_is_suspect_by_its_score_its_issue_or_its_objects(row, expected):
    assert label_check.is_suspect(row) is expected
