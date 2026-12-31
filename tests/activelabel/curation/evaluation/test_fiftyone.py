import uuid
from functools import partial
from types import SimpleNamespace

import fiftyone as fo
import numpy as np
import pytest

from activelabel.core.errors import CodedError
from activelabel.curation.evaluation import fiftyone as ef
from activelabel.curation.evaluation import semantic
from activelabel.curation.runs import fiftyone_runs
from activelabel.fiftyone_bridge import fields
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

BOX = [0.1, 0.1, 0.4, 0.4]
FAR = [0.6, 0.6, 0.3, 0.3]
SQUARE = [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]]]
FAR_SQUARE = [[[0.6, 0.6], [0.9, 0.6], [0.9, 0.9], [0.6, 0.9]]]


def make_dataset(tmp_path, task, truth):
    """A dataset whose samples ``i0``... have the given ground truth (a list of labels each)."""
    dataset = fo.Dataset(f"test-evaluation-{uuid.uuid4().hex[:8]}")
    samples = []
    for k, labels in enumerate(truth):
        sample = fo.Sample(filepath=str(tmp_path / f"{k}.png"), image_id=f"i{k}")
        sample[fields.GROUND_TRUTH] = fields.fo_label(task, labels)
        samples.append(sample)
    dataset.add_samples(samples)
    return dataset


def test_the_names_of_the_evaluation_of_a_model():
    assert ef.key_of(3) == "eval_m3" and ef.view_name(3) == "evaluation m3"
    assert ef.prediction_field(Task.DETECTION, 3) == "eval_m3"
    assert ef.prediction_field(Task.SEGMENTATION, 3) == "eval_m3"
    assert ef.prediction_field(Task.CLASSIFICATION, 3) == "eval_m3_pred"  # eval_m3 is FiftyOne's own field


def test_a_task_not_listed_is_refused(monkeypatch):
    monkeypatch.setattr(ef, "TASKS", (Task.CLASSIFICATION,))
    with pytest.raises(CodedError) as caught:
        ef.refuse(Task.KEYPOINTS)
    assert caught.value.code == "evaluation_task_unsupported" and caught.value.params == {"task": "keypoints"}
    with pytest.raises(CodedError):
        ef.evaluate(None, Task.KEYPOINTS, 1, {})
    ef.refuse(Task.CLASSIFICATION)


def test_polygons_need_shapely(monkeypatch):
    monkeypatch.setattr(ef, "find_spec", lambda name: None)
    with pytest.raises(CodedError) as caught:
        ef.refuse(Task.SEGMENTATION)
    assert caught.value.code == "evaluation_needs_shapely" and caught.value.params == {
        "install": "pip install shapely"
    }
    ef.refuse(Task.DETECTION)  # boxes do not
    ef.refuse(Task.SEGMENTATION, by_pixels=True)  # nor a semantic model, measured by its pixels (#1760)


def test_the_classes_are_listed_with_the_most_frequent_first():
    report = {
        "b": {"precision": 0.5, "recall": 1.0, "f1-score": 2 / 3, "support": 2},
        "a": {"precision": 1.0, "recall": 0.5, "f1-score": 2 / 3, "support": 4},
        "c": {"precision": 0.0, "recall": 0.0, "f1-score": 0.0, "support": 0},
        "micro avg": {"precision": 0.7, "recall": 0.7, "f1-score": 0.7, "support": 6},
        "macro avg": {"precision": 0.5, "recall": 0.5, "f1-score": 0.5, "support": 6},
        "accuracy": 0.7,
    }
    rows = ef.per_class(report)
    assert [r["class"] for r in rows] == ["a", "b", "c"]
    assert rows[0] == {"class": "a", "precision": 1.0, "recall": 0.5, "f1": 0.666667, "support": 4}
    no_image = {"class": "c", "precision": None, "recall": None, "f1": None, "support": 0}  # (#2360)
    assert rows[2] == no_image


def test_the_macro_f1_leaves_out_the_classes_without_images():
    report = {
        "a": {"precision": 1.0, "recall": 1.0, "f1-score": 1.0, "support": 1},
        "b": {"precision": 0.0, "recall": 0.0, "f1-score": 0.0, "support": 1},
        "pug": {"precision": 0.0, "recall": 0.0, "f1-score": 0.0, "support": 0},  # only predicted
        "macro avg": {"precision": 0.33, "recall": 0.33, "f1-score": 0.333333, "support": 2},
    }
    assert ef.macro_f1(report) == 0.5
    assert ef.macro_f1({"macro avg": {"f1-score": 0.4, "support": 0}}) == 0.0


def _ask_confusion_matrix(asked, classes, include_other, include_missing):
    """A fake ``confusion_matrix`` of the evaluation: notes what it was asked and gives a 4x4 matrix."""
    asked.update(classes=classes, other=include_other, missing=include_missing)
    return np.arange(16).reshape(4, 4)


def test_the_confusion_matrix_keeps_the_frequent_classes_and_sums_the_rest(monkeypatch):
    monkeypatch.setattr(ef, "MATRIX_CLASSES", 2)
    asked = {}
    confusion_matrix = partial(_ask_confusion_matrix, asked)
    rows = [{"class": name} for name in ("a", "b", "c")]
    got = ef.confusion(SimpleNamespace(confusion_matrix=confusion_matrix), rows, True)
    assert asked == {"classes": ["a", "b"], "other": True, "missing": True}
    assert got["classes"] == ["a", "b"] and got["other"] is True and got["missing"] is True
    assert got["matrix"][1] == [4, 5, 6, 7]


def test_the_worst_images_of_a_classification_are_the_wrong_ones_most_sure(monkeypatch):
    monkeypatch.setattr(ef, "WORST_IMAGES", 2)
    view = SimpleNamespace(
        values=lambda names: [["i0", "i1", "i2", "i3"], [True, False, False, False], [0.9, 0.6, 0.8, None]],
    )
    assert ef.worst_images(view, "eval_m1", "eval_m1_pred") == ["i2", "i1"]


def test_the_wrong_images_of_each_class_are_listed_the_most_sure_first():
    """#4107: Show errors of a class opens every image of that class the model got wrong."""
    view = SimpleNamespace(
        values=lambda names: [
            ["i0", "i1", "i2", "i3", "i4"],
            [True, False, False, False, False],
            ["a", "a", "b", "a", None],
            [0.9, 0.6, 0.8, 0.7, 0.9],
        ],
    )
    assert ef.class_errors(view, "eval_m1", "eval_m1_pred") == {"a": ["i3", "i1"], "b": ["i2"]}


@pytest.fixture
def classification(tmp_path):
    dataset = make_dataset(
        tmp_path, Task.CLASSIFICATION, [[Label("a")], [Label("a")], [Label("b")], [Label("b")], [Label("b")]]
    )
    yield dataset
    dataset.delete()


@pytest.mark.integration
def test_a_classification_is_evaluated_with_its_confusion_matrix_and_worst_images(classification):
    predictions = {
        "i0": [Label("a", score=0.9)],
        "i1": [Label("b", score=0.95)],  # wrong, and sure
        "i2": [Label("b", score=0.9)],
        "i3": [Label("a", score=0.6)],  # wrong, less sure
        "i4": [Label("b", score=0.8)],
    }
    result = ef.evaluate(classification, Task.CLASSIFICATION, 1, predictions)
    assert result["kind"] == "classification" and result["images"] == 5 and result["view"] == "evaluation m1"
    assert result["metrics"]["accuracy"] == 0.6 and 0 < result["metrics"]["macro_f1"] < 1
    assert result["worst"] == ["i1", "i3"]
    assert result["worst_notes"] == {  # #1762: what the model said on each of them
        "i1": {"truth": "a", "prediction": "b", "score": 0.95},
        "i3": {"truth": "b", "prediction": "a", "score": 0.6},
    }
    assert result["class_errors"] == {"a": ["i1"], "b": ["i3"]}  # #4107
    assert result["confusion"]["classes"] == ["b", "a"] and result["confusion"]["missing"] is False
    assert result["confusion"]["matrix"] == [[2, 1], [1, 1]]  # ground truth in rows, predictions in columns
    assert [r["class"] for r in result["classes"]] == ["b", "a"] and result["classes"][0]["support"] == 3
    assert result["fields"] == ["eval_m1_pred", "eval_m1"]
    assert "eval_m1" in classification.list_evaluations()  # the App's Model Evaluation panel lists it
    assert classification.has_sample_field("eval_m1_pred") and classification.has_sample_field("eval_m1")
    assert len(classification.load_saved_view("evaluation m1")) == 5


@pytest.mark.integration
def test_only_the_predicted_images_are_evaluated_and_again_starts_clean(classification):
    first = ef.evaluate(classification, Task.CLASSIFICATION, 1, {"i0": [Label("a", score=0.9)]})
    assert first["images"] == 1
    again = ef.evaluate(
        classification, Task.CLASSIFICATION, 1, {"i0": [Label("b", score=0.9)], "i2": [Label("b", score=0.9)]}
    )
    assert again["images"] == 2 and again["metrics"]["accuracy"] == 0.5
    assert classification.exists("eval_m1_pred").count() == 2
    assert len(classification.load_saved_view("evaluation m1")) == 2


@pytest.mark.integration
def test_a_classification_the_model_did_not_make_counts_as_wrong(classification):
    result = ef.evaluate(classification, Task.CLASSIFICATION, 2, {"i0": [Label("a", score=0.9)], "i1": []})
    assert result["images"] == 2 and result["metrics"]["accuracy"] == 0.5
    assert result["worst"] == ["i1"]
    assert result["worst_notes"] == {"i1": {"truth": "a", "prediction": None, "score": None}}
    # the image with no class is in the matrix, in the (none) column: every image is counted once
    assert result["confusion"]["missing"] is True
    assert sum(map(sum, result["confusion"]["matrix"])) == 2


@pytest.mark.integration
def test_a_model_that_predicted_nothing_at_all_is_evaluated_as_wrong_everywhere(classification):
    result = ef.evaluate(classification, Task.CLASSIFICATION, 3, {"i0": [], "i2": []})
    assert result["images"] == 2 and result["metrics"]["accuracy"] == 0.0


@pytest.mark.integration
def test_nothing_to_evaluate_is_an_error(classification):
    with pytest.raises(CodedError) as caught:
        ef.evaluate(classification, Task.CLASSIFICATION, 1, {"gone": [Label("a", score=0.9)]})
    assert caught.value.code == "no_images_in_part"


@pytest.fixture
def detection(tmp_path):
    dataset = make_dataset(
        tmp_path,
        Task.DETECTION,
        [
            [Label("car", bbox=BOX)],
            [Label("car", bbox=BOX), Label("bus", bbox=FAR)],
            [],
            [Label("bus", bbox=BOX)],
        ],
    )
    yield dataset
    dataset.delete()


@pytest.mark.integration
def test_detections_are_evaluated_with_the_map_and_their_misses(detection):
    predictions = {
        "i0": [Label("car", bbox=BOX, score=0.9)],  # right
        "i1": [Label("car", bbox=BOX, score=0.8)],  # the bus is missed
        "i2": [Label("car", bbox=FAR, score=0.7)],  # nothing there: a false positive
        "i3": [Label("car", bbox=BOX, score=0.6)],  # wrong class
    }
    result = ef.evaluate(detection, Task.DETECTION, 4, predictions)
    metrics = result["metrics"]
    assert result["kind"] == "detection" and result["images"] == 4
    assert (metrics["tp"], metrics["fp"], metrics["fn"]) == (2, 2, 2)
    assert metrics["precision"] == 0.5 and metrics["recall"] == 0.5 and metrics["f1"] == 0.5
    assert 0 < metrics["map"] <= 1
    assert result["worst"] == ["i3", "i1", "i2"]  # two mistakes, then one each; i0 was right
    counts = {i: {"fp": note["fp"], "fn": note["fn"]} for i, note in result["worst_notes"].items()}
    assert counts == {"i3": {"fp": 1, "fn": 1}, "i1": {"fp": 0, "fn": 1}, "i2": {"fp": 1, "fn": 0}}
    assert all(note["boxes"] for note in result["worst_notes"].values())  # each note carries its boxes
    assert result["class_errors"] == {"bus": ["i1", "i3"], "car": ["i2", "i3"]}  # #4107: misses and extras
    assert result["confusion"]["missing"] is True and result["confusion"]["other"] is False
    assert len(result["confusion"]["matrix"]) == len(result["confusion"]["classes"]) + 1
    assert result["fields"] == ["eval_m4", "eval_m4_tp", "eval_m4_fp", "eval_m4_fn"]
    assert "eval_m4" in detection.list_evaluations() and detection.has_sample_field("eval_m4_fp")


@pytest.mark.integration
def test_an_image_where_the_model_found_nothing_counts_its_misses(detection):
    result = ef.evaluate(detection, Task.DETECTION, 5, {"i0": [], "i1": [Label("car", bbox=BOX, score=0.9)]})
    assert result["images"] == 2 and result["metrics"]["fn"] == 2 and result["metrics"]["tp"] == 1
    assert result["worst"] == ["i0", "i1"]  # i0: two misses; i1: the bus


@pytest.mark.integration
def test_precision_recall_and_f1_count_only_the_predictions_at_the_threshold(detection):
    """#1761: a prediction below the threshold no longer counts (its object is missed); the mAP keeps all."""
    predictions = {
        "i0": [Label("car", bbox=BOX, score=0.9), Label("car", bbox=FAR, score=0.1)],  # right; an extra
        "i1": [Label("car", bbox=BOX, score=0.2)],  # right but doubtful: below 0.5 the car is missed
        "i2": [Label("car", bbox=FAR, score=0.7)],  # nothing there
        "i3": [Label("bus", bbox=BOX, score=0.6)],  # right
    }
    every = ef.evaluate(detection, Task.DETECTION, 6, predictions, threshold=0.0)["metrics"]
    assert (every["tp"], every["fp"], every["fn"]) == (3, 2, 1)
    result = ef.evaluate(detection, Task.DETECTION, 6, predictions, threshold=0.5)
    metrics = result["metrics"]
    assert (metrics["tp"], metrics["fp"], metrics["fn"]) == (2, 1, 2) and metrics["threshold"] == 0.5
    assert (metrics["precision"], metrics["recall"], metrics["f1"]) == (0.666667, 0.5, 0.571429)
    assert metrics["map"] == every["map"]
    rows = {row["class"]: row for row in result["classes"]}
    assert (rows["car"]["precision"], rows["car"]["recall"], rows["car"]["support"]) == (0.5, 0.5, 2)
    assert (rows["bus"]["precision"], rows["bus"]["recall"]) == (1.0, 0.5)
    assert result["confusion"]["classes"] == ["bus", "car"]  # as frequent: by name
    assert result["confusion"]["matrix"] == [[1, 0, 1], [0, 1, 1], [0, 1, 0]]  # the last row: the car on i2
    assert result["worst"] == ["i1", "i2"]
    assert result["class_errors"] == {"bus": ["i1"], "car": ["i1", "i2"]}  # the doubtful car is missed


@pytest.mark.integration
def test_a_class_only_guessed_below_the_threshold_is_not_listed(detection):
    """A class with no object and no prediction at the threshold would show an empty row and column."""
    predictions = {
        "i0": [Label("car", bbox=BOX, score=0.9), Label("van", bbox=FAR, score=0.1)],  # van: below 0.5
        "i3": [Label("bus", bbox=BOX, score=0.6)],
    }
    result = ef.evaluate(detection, Task.DETECTION, 7, predictions, threshold=0.5)
    assert sorted(row["class"] for row in result["classes"]) == ["bus", "car"]
    assert result["confusion"]["classes"] == ["bus", "car"]


@pytest.fixture
def segmentation(tmp_path):
    pytest.importorskip("shapely")  # FiftyOne compares polygons with it (an extra of activelabel[fiftyone])
    dataset = make_dataset(
        tmp_path,
        Task.SEGMENTATION,
        [
            [Label("leaf", polygons=SQUARE)],
            [Label("leaf", polygons=SQUARE)],
            [Label("leaf", polygons=SQUARE)],
        ],
    )
    yield dataset
    dataset.delete()


@pytest.mark.integration
def test_polygons_are_evaluated_as_polylines_with_their_iou(segmentation):
    predictions = {
        "i0": [Label("leaf", polygons=SQUARE, score=0.9)],
        "i1": [Label("leaf", polygons=FAR_SQUARE, score=0.9)],  # does not overlap
        "i2": [],
    }
    result = ef.evaluate(segmentation, Task.SEGMENTATION, 1, predictions)
    metrics = result["metrics"]
    assert (metrics["tp"], metrics["fp"], metrics["fn"]) == (1, 1, 2)
    assert result["worst"] == ["i1", "i2"]
    assert segmentation.has_sample_field("eval_m1") and "eval_m1" in segmentation.list_evaluations()


@pytest.mark.integration
def test_a_deleted_model_leaves_nothing_in_the_dataset(classification):
    ef.evaluate(classification, Task.CLASSIFICATION, 4, {"i0": [Label("a", score=0.9)]})
    fiftyone_runs.record(classification, "evaluation", suffix="_m4", model=4)
    ef.forget(classification, 4)
    assert "eval_m4" not in classification.list_evaluations()
    assert not classification.has_sample_field("eval_m4_pred") and not classification.has_sample_field(
        "eval_m4"
    )
    assert "activelabel_evaluation_m4" not in classification.list_runs()
    assert not classification.has_saved_view("evaluation m4")
    ef.forget(classification, 4)  # nothing left: no error


POSE = [[0.2, 0.2, 2], [0.3, 0.2, 2], [0.25, 0.3, 2]]
SHIFTED = [[x + 0.05, y, v] for x, y, v in POSE]


@pytest.fixture
def poses(tmp_path):
    truth = [[Label("person", bbox=BOX, keypoints=POSE)], [Label("person", bbox=BOX, keypoints=POSE)], []]
    dataset = make_dataset(tmp_path, Task.KEYPOINTS, truth)
    yield dataset, {f"i{k}": labels for k, labels in enumerate(truth)}
    dataset.delete()


@pytest.mark.integration
def test_poses_are_scored_by_their_mean_oks_and_the_worst_listed(poses):
    """#960: one field with the mean OKS of each image, the lowest first among the worst."""
    dataset, truth = poses
    predictions = {
        "i0": [Label("person", bbox=BOX, keypoints=POSE, score=0.9)],
        "i1": [Label("person", bbox=BOX, keypoints=SHIFTED, score=0.9)],
        "i2": [],
    }
    result = ef.evaluate(dataset, Task.KEYPOINTS, 6, predictions, truth)
    assert result["kind"] == "keypoints" and result["images"] == 2 and result["fields"] == ["eval_m6"]
    assert result["worst"] == ["i1"] and result["metrics"]["poses"] == 2
    assert 0 < result["worst_notes"]["i1"]["oks"] < 1
    scores = dict(zip(*dataset.values(["image_id", "eval_m6"]), strict=True))
    assert scores["i0"] == pytest.approx(1.0) and 0 < scores["i1"] < 1 and scores["i2"] is None
    assert dataset.has_saved_view("evaluation m6")
    with pytest.raises(CodedError):
        ef.evaluate(dataset, Task.KEYPOINTS, 6, {"i2": []}, truth)


@pytest.mark.integration
def test_a_semantic_model_is_measured_by_its_pixels_without_fiftyone_s_object_evaluation(
    tmp_path, monkeypatch
):
    """#1760: mIoU, Dice and pixel accuracy of the pixels; the polygons and the IoU of each image are kept."""
    monkeypatch.setattr(ef, "find_spec", lambda name: None)  # no shapely needed
    truth = {"i0": [Label("leaf", polygons=SQUARE)], "i1": [Label("leaf", polygons=SQUARE)]}
    dataset = make_dataset(tmp_path, Task.SEGMENTATION, list(truth.values()))
    try:
        pixels = semantic.PixelScores(["leaf"], truth, {"i0": (10, 10), "i1": (10, 10)})
        square = semantic.truth_map(truth["i0"], ["leaf"], 10, 10) == 1  # the 4 x 4 pixels of SQUARE
        pixels.add("i0", [{"label": "leaf", "mask": _rle(square)}])  # exact
        pixels.add("i1", [])  # missed
        predictions = {"i0": [Label("leaf", polygons=SQUARE, score=0.9)], "i1": []}
        result = ef.evaluate(dataset, Task.SEGMENTATION, 3, predictions, pixels=pixels)
        assert result["kind"] == "semantic" and result["images"] == 2
        assert result["metrics"] == {"miou": 0.5, "dice": 0.666667, "pixel_accuracy": 0.92, "pixels": 200}
        assert result["worst"] == ["i1"] and result["fields"] == ["eval_m3_pred", "eval_m3"]
        assert result["worst_notes"] == {"i1": {"miou": 0.0}}
        assert dict(zip(*dataset.values(["image_id", "eval_m3"]), strict=True)) == {"i0": 1.0, "i1": 0.0}
        assert len(dataset.values("eval_m3_pred.polylines")[0]) == 1
        assert "eval_m3" not in dataset.list_evaluations() and dataset.has_saved_view("evaluation m3")
    finally:
        dataset.delete()


def _rle(mask):
    """Run-length form of a boolean mask (zeros first), as the worker sends it."""
    flat = mask.reshape(-1).tolist()
    counts, current, run = [], False, 0
    for value in flat:
        if value != current:
            counts.append(run)
            current, run = value, 0
        run += 1
    counts.append(run)
    return {"size": list(mask.shape), "counts": counts}
