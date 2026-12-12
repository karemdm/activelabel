"""The scores of the YOLO worker (``yolo_eval.py``): Ultralytics' metrics and the evaluated photos."""

from types import SimpleNamespace

import numpy as np
import pytest
from worker_loader import load_worker
from yolo_cases import CLASSES, curved_metric, fake_metric, fake_metrics, make_spec

torch = pytest.importorskip("torch", reason="the YOLO worker needs torch (CI job 'training workers')")


@pytest.fixture(scope="module")
def yolo_scores():
    return load_worker("yolo_eval")


def test_scores_have_the_shape_of_the_other_workers(yolo_scores):
    scores = yolo_scores.scores_of(fake_metrics(0.4, "instance"), CLASSES, "instance")
    assert scores["map50_95"] == 0.4 and scores["map50"] == pytest.approx(0.5)
    assert scores["mask_map50"] == pytest.approx(0.6) and scores["mask_map50_95"] == pytest.approx(0.45)
    assert scores["per_class"]["b"] == {"ap50": pytest.approx(0.5), "ap50_95": 0.4, "support": 7}
    assert yolo_scores.epoch_scores(scores) == {
        "val_map50": scores["map50"],
        "val_map50_95": 0.4,
        "val_mask_map50": scores["mask_map50"],
        "val_mask_map50_95": scores["mask_map50_95"],
    }
    pose = yolo_scores.scores_of(fake_metrics(0.4, "keypoints"), CLASSES, "keypoints")
    assert "kp_map50" in pose and "kp_map50_95" in pose and "mask_map50" not in pose
    short = yolo_scores.per_class_scores(fake_metric(0.5, 0.4, indexes=(1, 5)), CLASSES)
    assert (
        list(short) == ["b"] and short["b"]["support"] == 0
    )  # an index the project does not have is skipped


def test_curves_come_from_ultralytics_on_the_grid_of_the_other_workers(yolo_scores):
    metrics = SimpleNamespace(box=curved_metric(), nt_per_class=[5, 7])
    scores = yolo_scores.scores_of(metrics, CLASSES, "detection")
    curves = scores["curves"]
    assert curves["match"] == "box" and len(curves["confidence"]) == 101
    assert curves["classes"]["b"]["support"] == 7
    assert curves["classes"]["a"]["recall"][50] == pytest.approx(0.5, abs=1e-3)
    assert "val_curves" not in yolo_scores.epoch_scores(scores)  # epoch rows keep only the metrics
    assert scores["suggested_threshold"] == 0.0  # F1 falls as the confidence grows: best with everything
    assert "val_suggested_threshold" not in yolo_scores.epoch_scores(scores)
    assert "suggested_threshold" not in yolo_scores.scores_of(metrics, CLASSES, "detection", suggest=False)
    instance = SimpleNamespace(box=fake_metric(0.5, 0.4), seg=curved_metric(), nt_per_class=[5, 7])
    assert yolo_scores.scores_of(instance, CLASSES, "instance")["curves"]["match"] == "mask"
    assert "curves" not in yolo_scores.scores_of(
        fake_metrics(0.4), CLASSES, "detection"
    )  # Ultralytics gave none


def test_the_evaluation_fits_the_photo_as_the_dataset_does(yolo_scores, tmp_path):
    spec = make_spec(tmp_path, resize="stretch")
    item = {**spec["parts"]["val"][0]}
    item["objects"] = [*item["objects"], {"label": 1}]  # an object without a shape is not in the labels
    photo, objects = yolo_scores.part_photo(item, 64, "stretch")
    gt = yolo_scores.ground_truth(objects, "detection", 0, *photo.size)
    assert photo.size == (64, 64) and gt["labels"].tolist() == [0]
    np.testing.assert_allclose(gt["boxes"], [[6.4, 12.8, 38.4, 44.8]])


def test_classification_scores_come_from_ultralytics_confusion_matrix(yolo_scores):
    """Ultralytics counts ``matrix[predicted][true]``; the scores use ``[true][predicted]``."""
    matrix = [[3, 1], [0, 2]]  # predicted a: 3 true a, 1 true b; predicted b: 2 true b
    scores = yolo_scores.classification_scores(matrix, ["a", "b"])
    assert scores["confusion_matrix"] == [[3, 0], [1, 2]] and scores["images"] == 6
    assert scores["accuracy"] == pytest.approx(5 / 6) and 0 < scores["macro_f1"] < 1
    assert set(scores["per_class"]) == {"a", "b"}
    assert yolo_scores.scores_of(None, ["a", "b"], "classification", matrix)["accuracy"] == pytest.approx(
        5 / 6
    )
    with pytest.raises(ValueError, match="confusion matrix"):
        yolo_scores.scores_of(object(), ["a", "b"], "classification")
