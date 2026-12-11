"""The validation of the detection worker (``detection_eval.py``)."""

from types import SimpleNamespace

import numpy as np
import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def e():
    return load_worker("detection_eval")


def test_score_threshold_is_read_and_set_on_both_model_kinds(e):
    """Two-stage models keep it in roi_heads, one-stage ones on the model; a stand-in has none."""
    two = SimpleNamespace(roi_heads=SimpleNamespace(score_thresh=0.5))
    one = SimpleNamespace(score_thresh=0.3)
    e.set_score_thresh(two, 0.0)
    e.set_score_thresh(one, 0.0)
    assert e.get_score_thresh(two) == 0.0 and e.get_score_thresh(one) == 0.0
    assert e.get_score_thresh(SimpleNamespace()) is None


def test_pck_counts_the_points_near_the_labelled_ones(e):
    keypoints = np.array([[[2.0, 2.0, 2.0], [4.0, 6.0, 1.0], [0.0, 0.0, 0.0]]])
    gt = {"boxes": np.array([[2.0, 2.0, 4.0, 6.0]]), "labels": np.array([1]), "keypoints": keypoints}
    good = {**gt, "scores": np.array([0.9]), "keypoints": keypoints + 0.1}
    assert e.pck_counts(good, gt) == (2, 2)
    far = {**good, "keypoints": keypoints + 3.0}
    assert e.pck_counts(far, gt) == (0, 2)
    assert e.pck_counts({**good, "scores": np.array([0.1])}, gt) == (0, 2)


class StandInDetector:
    """The same detections for every image: a cat on the cat, a dog on the other cat, a stray cat."""

    def __init__(self, torch):
        self.torch = torch

    def eval(self):
        return self

    def __call__(self, images):
        t = self.torch
        out = {
            "boxes": t.tensor([[0, 0, 10, 10], [20, 20, 30, 30], [50, 50, 60, 60]], dtype=t.float32),
            "scores": t.tensor([0.9, 0.8, 0.3]),
            "labels": t.tensor([1, 2, 1]),  # 1-based, as torchvision answers (0 is the background)
        }
        return [out for _ in images]


def test_evaluate_writes_curves_the_suggestion_and_the_matrix_of_objects(e):
    torch = pytest.importorskip("torch")
    target = {
        "boxes": torch.tensor([[0, 0, 10, 10], [20, 20, 30, 30]], dtype=torch.float32),
        "labels": torch.tensor([1, 1]),
    }
    loader = [([torch.zeros(3, 64, 64)], [target])]
    spec = {"task": "detection", "classes": ["cat", "dog"]}
    val = e.evaluate(StandInDetector(torch), loader, spec, "cpu", torch)
    assert set(val["curves"]["classes"]) == {"cat"} and val["curves"]["match"] == "box"
    # 10 x 10 boxes on a 64 x 64 image: 2.4 % of it, the "small" objects (#886)
    assert val["by_size"]["small"]["objects"] == 2 and val["by_size"]["tiny"]["map50"] is None
    # one cat right at any confidence up to 0.9; the stray cat (0.3) only lowers the precision below it
    assert val["suggested_threshold"] == pytest.approx(0.6, abs=0.01)
    confusion = val["confusion"]
    assert confusion["classes"] == ["cat", "dog"] and confusion["threshold"] == val["suggested_threshold"]
    assert confusion["matrix"] == [[1, 1, 0], [0, 0, 0], [0, 0, 0]]  # the cat found, the cat called a dog
    test = e.evaluate(StandInDetector(torch), loader, spec, "cpu", torch, 0.2)
    assert "suggested_threshold" not in test and test["confusion"]["threshold"] == 0.2
    assert test["confusion"]["matrix"] == [[1, 1, 0], [0, 0, 0], [1, 0, 0]]  # the stray cat counts at 0.2
    assert "image_hits" not in test
    kept = e.evaluate(StandInDetector(torch), loader, spec, "cpu", torch, 0.2, keep_hits=True)
    assert (
        kept["image_hits"]["metric"] == "map50" and kept["image_hits"]["images"] == 1
    )  # the interval (#964)


class StandInPose:
    """One pose 2 px off each labelled point, on the object's box."""

    def __init__(self, torch):
        self.torch = torch

    def eval(self):
        return self

    def __call__(self, images):
        t = self.torch
        out = {
            "boxes": t.tensor([[0, 0, 20, 20]], dtype=t.float32),
            "scores": t.tensor([0.9]),
            "labels": t.tensor([1]),
            "keypoints": t.tensor([[[7.0, 5.0, 1.0], [17.0, 15.0, 1.0]]]),
        }
        return [out for _ in images]


@pytest.mark.parametrize(("sigmas", "hit"), [([0.2, 0.2], True), ([0.01, 0.01], False)])
def test_evaluate_measures_the_oks_with_the_tolerances_of_the_spec(e, sigmas, hit):
    """#878: ``keypoint_sigmas`` of the spec are the tolerance of each point."""
    torch = pytest.importorskip("torch")
    target = {
        "boxes": torch.tensor([[0, 0, 20, 20]], dtype=torch.float32),
        "labels": torch.tensor([1]),
        "keypoints": torch.tensor([[[5.0, 5.0, 2.0], [15.0, 15.0, 2.0]]]),
    }
    loader = [([torch.zeros(3, 32, 32)], [target])]
    spec = {"task": "keypoints", "classes": ["person"], "keypoint_sigmas": sigmas}
    result = e.evaluate(StandInPose(torch), loader, spec, "cpu", torch)
    assert (result["kp_map50"] == 1.0) is hit and result["map50"] == 1.0
