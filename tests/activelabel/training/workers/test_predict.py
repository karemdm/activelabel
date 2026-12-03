import json
import math

import numpy as np
import pytest
from PIL import Image
from tiny_hf import tiny_owl
from worker_loader import WORKERS, load_worker

try:  # torch lives only in the worker environment; tests that need it are skipped without it
    import torch
except ImportError:
    torch = None


@pytest.fixture(scope="module")
def module():
    return load_worker("predict")


def test_worker_skips_unmapped_categories(module):
    classes = [None, "car", None]  # category 1 unmapped, 2 → car, 3 unmapped
    out = module.detection_labels(
        [[0, 0, 10, 10], [0, 0, 20, 20], [0, 0, 30, 30]],
        [1, 2, 3],
        [0.9, 0.9, 0.9],
        100,
        100,
        classes,
        0.5,
        "m1",
    )
    assert [o["label"] for o in out] == ["car"]


def test_oriented_boxes_are_written_as_one_polygon_each(module):
    out = module.detection_labels(
        [[10, 10, 30, 50]],
        [1],
        [0.9],
        100,
        200,
        ["ship"],
        0.5,
        "m1",
        polygons=[[[30, 10], [30, 50], [10, 50], [10, 10]]],
    )
    assert out[0]["polygons"] == [[[0.3, 0.05], [0.3, 0.25], [0.1, 0.25], [0.1, 0.05]]]
    assert out[0]["bbox"] == [0.1, 0.05, 0.2, 0.2]
    assert module.flips(True, "obb", None, None) is False  # never mirrored


def test_classification_labels_need_the_threshold(module):
    assert module.classification_labels([0.1, 0.7, 0.2], ["a", "b", "c"], 0.5, "m1") == [
        {"label": "b", "score": 0.7, "model": "m1"}
    ]
    assert module.classification_labels([0.4, 0.3, 0.3], ["a", "b", "c"], 0.5, "m1") == []


def test_mask_step_and_clamp(module):
    assert module.mask_step(10, 10) == 1
    assert module.mask_step(module.MAX_MASK_SIDE * 3, 5) == 3
    assert module._clamp(-1) == 0.0 and module._clamp(2) == 1.0 and module._clamp(0.3) == 0.3


def test_encode_mask_run_lengths(module):
    mask = np.array([[True, True, False], [False, True, True]])
    assert module.encode_mask(mask) == {"size": [2, 3], "counts": [0, 2, 2, 2]}
    assert module.encode_mask(np.zeros((2, 2), dtype=bool)) == {"size": [2, 2], "counts": [4]}


class _FakeDetector:
    """Returns one box at fixed input pixels and remembers the size of the image it was given."""

    def __call__(self, images):
        self.shape = tuple(images[0].shape)
        return [
            {
                "boxes": torch.tensor([[10.0, 35.0, 30.0, 45.0]]),
                "labels": torch.tensor([1]),
                "scores": torch.tensor([0.9]),
                "keypoints": torch.tensor([[[10.0, 35.0, 1.0]]]),
                "masks": torch.ones(1, 1, *self.shape[1:]),
            }
        ]


def test_detect_takes_a_letterbox_prediction_back_to_the_photo(module):
    model = _FakeDetector()
    found = module.detect(model, Image.new("RGB", (400, 200)), "keypoints", "cpu", 100, "letterbox")
    assert model.shape == (3, 100, 100)
    assert found["boxes"][0] == pytest.approx([40, 40, 120, 80])
    assert found["keypoints"][0][0][:2] == pytest.approx([40, 40])
    legacy = module.detect(model, Image.new("RGB", (400, 200)), "instance", "cpu")
    assert model.shape == (3, 200, 400) and legacy["boxes"][0] == pytest.approx([10, 35, 30, 45])
    assert legacy["masks"][0].shape == (200, 400)
    boxed = module.detect(model, Image.new("RGB", (400, 200)), "instance", "cpu", 100, "letterbox")
    assert boxed["masks"][0].shape == (200, 400) and boxed["masks"][0].all()


BOXES = [[0, 0, 50, 50], [2, 2, 52, 52], [60, 60, 70, 70], [0, 0, 49, 49], [80, 80, 82, 82]]
LABELS = [1, 1, 1, 2, 1]
SCORES = [0.9, 0.8, 0.7, 0.85, 0.6]


def test_select_detections_applies_nms_per_class_by_default(module):
    picked = module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, {"nms_iou": 0.5})
    assert picked == [0, 3, 2, 4]  # box 1 overlaps box 0 (same class); box 3 is another class


def test_select_detections_can_apply_nms_across_classes(module):
    opts = {"nms_iou": 0.5, "class_agnostic_nms": True}
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, opts) == [0, 2, 4]


def test_select_detections_threshold_size_most_and_classes(module):
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.75) == [0, 3, 1]
    opts = {"min_size": 0.05}
    assert 4 not in module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, opts)
    opts = {"max_detections": 2}
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", "b"], 0.5, opts) == [0, 3]
    assert module.select_detections(BOXES, LABELS, SCORES, 100, 100, ["a", None], 0.5) == [0, 1, 2, 4]


def test_classification_margin_and_classes_not_chosen(module):
    assert module.classification_labels([0.5, 0.45, 0.05], ["a", "b", "c"], 0.4, "m1", margin=0.1) == []
    assert module.classification_labels([0.6, 0.3, 0.1], ["a", "b", "c"], 0.4, "m1", margin=0.1)
    # the best class was not chosen: no label, never the second best in its place
    assert module.classification_labels([0.7, 0.2, 0.1], ["", "b", "c"], 0.1, "m1") == []


class Head:
    def __init__(self) -> None:
        self.score_thresh, self.nms_thresh, self.detections_per_img = 0.05, 0.5, 100


class Detector:
    def __init__(self) -> None:
        self.roi_heads = Head()


def test_tune_detector_sets_threshold_nms_and_objects(module):
    model = Detector()
    module.tune_detector(model, 0.01, {"nms_iou": 0.3, "max_detections": 500})
    assert (model.roi_heads.score_thresh, model.roi_heads.nms_thresh) == (0.01, 0.3)
    assert model.roi_heads.detections_per_img == 500
    module.tune_detector(model, 0.5, {"max_detections": 5})
    assert model.roi_heads.score_thresh == 0.01 and model.roi_heads.detections_per_img == 500


def test_instance_masks_follow_the_mask_threshold(module):
    if torch is None:
        pytest.skip("needs torch")
    probabilities = torch.full((1, 1, 4, 4), 0.6)
    assert module.instance_masks(probabilities, 4, 4)[0].all()
    assert not module.instance_masks(probabilities, 4, 4, 0.7)[0].any()


def classification_spec(tmp_path, logits):
    """A spec for a small untrained classifier saved to ``tmp_path`` (no download: no pretrained weights)."""
    checkpoint = tmp_path / "best.pt"
    images = []
    for n, colour in enumerate(((255, 0, 0), (0, 0, 255))):
        path = tmp_path / f"{n}.png"
        Image.new("RGB", (40, 30), colour).save(path)
        images.append({"id": f"i{n}", "path": str(path)})
    build = {
        "model": "resnet18",
        "family": "torchvision",
        "classes": ["a", "b", "c"],
        "params": {"image_size": 32},
    }
    return (
        checkpoint,
        build,
        {
            "task": "classification",
            "classes": ["a", "b", "c"],
            "threshold": 0.0,
            "model": "m1",
            "items": images,
            "device": "cpu",
            "checkpoint": str(checkpoint),
            "worker": "classification",
            "build": build,
            "logits": logits,
        },
    )


@pytest.mark.parametrize("logits", [True, False])
def test_a_classification_sends_its_logits_on_request(module, tmp_path, capsys, monkeypatch, logits):
    """#612/#662: the label checks read the raw outputs of a classification model."""
    monkeypatch.syspath_prepend(str(WORKERS))  # predict imports the worker that builds the network
    checkpoint, build, spec = classification_spec(tmp_path, logits)
    classifier = load_worker("classification")
    model, _head = classifier.build_model(build, False)
    torch.save({"state_dict": model.state_dict(), "image_size": 32}, checkpoint)
    module.predict(spec)
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    predictions = [e for e in events if e["event"] == "prediction"]
    assert [e["id"] for e in predictions] == ["i0", "i1"]
    for event in predictions:
        if logits:
            assert len(event["logits"]) == 3 and all(isinstance(x, float) for x in event["logits"])
        else:
            assert "logits" not in event


class _ColourNet:
    """A tiny ImageNet-like classifier: four outputs, fixed weights of the mean colour; remembers its inputs.

    Output 1 follows blue and output 2 red (after the ImageNet normalisation), the others stay at zero.
    """

    def __init__(self):
        self.shapes = []
        self.weight = torch.tensor([[0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 0.0, 0.0]])

    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, batch):
        self.shapes.append(tuple(batch.shape[2:]))
        return batch.mean((2, 3)) @ self.weight.T


def test_a_public_imagenet_network_writes_the_mapped_class_of_its_best_category(
    module, tmp_path, capsys, monkeypatch
):
    """#728, end to end in the worker: built by the classification worker, centre-cropped, mapped."""
    if torch is None:
        pytest.skip("needs torch")
    monkeypatch.syspath_prepend(str(WORKERS))  # predict imports the worker that builds the network
    net = _ColourNet()
    asked = []
    monkeypatch.setattr(
        module.torchvision.models,
        "tiny_imagenet",
        lambda weights: asked.append(weights) or net,
        raising=False,
    )
    items = []
    for n, colour in enumerate(((255, 0, 0), (0, 0, 255))):
        path = tmp_path / f"{n}.png"
        Image.new("RGB", (60, 40), colour).save(path)
        items.append({"id": f"i{n}", "path": str(path)})
    public = {
        "builder": "tiny",
        "categories": ["c0", "c1", "c2", "c3"],
        "mapping": {"c2": "red", "c3": "other"},  # c1 (blue) is not mapped
        "task": "classification",
        "build": {"model": "tiny_imagenet", "family": "torchvision", "image_size": 32},
    }
    spec = {"public": public, "task": "classification", "threshold": 0.3, "model": "m3", "items": items}
    totals = module.predict({**spec, "device": "cpu"})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    predictions = {e["id"]: e for e in events if e["event"] == "prediction"}
    assert asked == ["DEFAULT"] and net.shapes == [(32, 32), (32, 32)]  # the photo cropped to its input
    (red,) = predictions["i0"]["labels"]
    assert red["label"] == "red" and red["model"] == "m3" and red["score"] > 0.3
    assert predictions["i1"]["labels"] == []  # its best category is not mapped: no other one in its place
    assert predictions["i1"]["signals"] and predictions["i0"]["signals"]  # both rank the images to annotate
    assert totals == {"images": 1, "objects": 1, "unreadable": 0}


class _ColourSegNet:
    """A tiny torchvision-like semantic network: a 1x1 convolution, channel 1 follows red and 2 blue.

    Channel 0 (the background) stays at zero; remembers the sides of its inputs.
    """

    def __init__(self):
        self.shapes = []
        self.conv = torch.nn.Conv2d(3, 3, 1)
        with torch.no_grad():
            self.conv.weight.copy_(torch.tensor([[0.0, 0, 0], [2, 0, 0], [0, 0, 2]]).view(3, 3, 1, 1))
            self.conv.bias.zero_()

    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, batch):
        self.shapes.append(tuple(batch.shape[2:]))
        return {"out": self.conv(batch)}


def test_a_public_semantic_network_writes_the_mask_of_its_mapped_categories(
    module, tmp_path, capsys, monkeypatch
):
    """#728, end to end in the worker: built by the segmentation worker, letterboxed, background dropped."""
    if torch is None:
        pytest.skip("needs torch")
    monkeypatch.syspath_prepend(str(WORKERS))  # predict imports the worker that builds the network
    net = _ColourSegNet()
    asked = []
    monkeypatch.setattr(
        module.torchvision.models.segmentation,
        "lraspp_mobilenet_v3_large",
        lambda weights: asked.append(weights) or net,
    )
    path = tmp_path / "half.png"
    photo = Image.new("RGB", (60, 40), (0, 0, 255))
    photo.paste((255, 0, 0), (0, 0, 30, 40))  # the left half red, the right half blue
    photo.save(path)
    public = {
        "builder": "lraspp_mobilenet_v3_large",
        "categories": ["__background__", "c1", "c2"],
        "mapping": {"c1": "red"},  # c2 (blue) is not mapped
        "task": "semantic",
        "build": {"model": "lraspp_mobilenet_v3_large", "family": "torchvision", "image_size": 32},
    }
    items = [{"id": "i0", "path": str(path)}]
    spec = {"public": public, "task": "semantic", "threshold": 0.3, "model": "m4", "items": items}
    totals = module.predict({**spec, "device": "cpu"})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    assert asked == ["DEFAULT"] and net.shapes == [(32, 32)]
    (red,) = prediction["labels"]  # nothing for the blue half: its category is not mapped
    assert red["label"] == "red" and red["model"] == "m4" and red["score"] > 0.3
    assert red["mask"]["size"] == [40, 60] and red["mask"]["counts"][:2] == [0, 30]  # the left half, row 1
    assert sum(red["mask"]["counts"][1::2]) == 30 * 40
    assert totals == {"images": 1, "objects": 1, "unreadable": 0}


def test_regression_labels_give_the_values_back_in_their_units(module):
    """#712: outputs are normalised targets; a value has no score, only the model."""
    out = module.regression_labels(
        [0.5, -1.0, 2.0], ["age", "", "h"], [30.0, 0.0, 1.0], [10.0, 1.0, 0.5], "m4"
    )
    assert out == [
        {"label": "age", "value": 35.0, "model": "m4"},  # 0.5 * 10 + 30
        {"label": "h", "value": 2.0, "model": "m4"},  # the empty name was not chosen
    ]
    assert module.regression_labels([float("nan")], ["age"], [0.0], [1.0], "m4") == []


def test_a_regression_model_predicts_one_value_per_target(module, tmp_path, capsys, monkeypatch):
    """#712: a small untrained regression network (a classifier with one output per target) end to end."""
    monkeypatch.syspath_prepend(str(WORKERS))  # predict imports the worker that builds the network
    checkpoint, build, spec = classification_spec(tmp_path, False)
    build["classes"] = ["age", "h"]
    spec.update(task="regression", classes=["age", "h"], worker="regression", keep=["h"])
    model, _head = load_worker("classification").build_model(build, False)
    meta = {"image_size": 32, "resize": "stretch", "target_mean": [30.0, 1.7], "target_std": [10.0, 0.1]}
    torch.save({"state_dict": model.state_dict(), **meta}, checkpoint)
    totals = module.predict(spec)
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    predictions = [e for e in events if e["event"] == "prediction"]
    assert [e["id"] for e in predictions] == ["i0", "i1"] and totals["objects"] == 2
    for event in predictions:
        (label,) = event["labels"]  # only the target chosen
        assert label["label"] == "h" and label["model"] == "m1" and "score" not in label
        assert isinstance(label["value"], float)
    torch.save({"state_dict": model.state_dict(), "image_size": 32}, checkpoint)  # no mean and spread
    with pytest.raises(ValueError, match="mean and spread"):
        module.predict(spec)


def test_classification_signals_keep_the_two_best_and_the_normalised_entropy(module):
    out = module.classification_signals([0.2, 0.7, 0.1])
    entropy = -sum(p * math.log(p) for p in (0.7, 0.2, 0.1)) / math.log(3)
    assert out["p1"] == 0.7 and out["p2"] == 0.2
    assert out["entropy"] == pytest.approx(entropy, abs=1e-4) and 0.72 < out["entropy"] < 0.74


def test_classification_signals_of_a_certain_prediction_have_no_entropy(module):
    assert module.classification_signals([1.0, 0.0, 0.0]) == {"p1": 1.0, "p2": 0.0, "entropy": 0.0}


def test_classification_signals_of_a_uniform_prediction_have_the_largest_entropy(module):
    out = module.classification_signals([0.25, 0.25, 0.25, 0.25])
    assert out == {"p1": 0.25, "p2": 0.25, "entropy": 1.0}


def test_classification_signals_of_a_single_class(module):
    assert module.classification_signals([1.0]) == {"p1": 1.0, "p2": 0.0, "entropy": 0.0}


def test_classification_signals_are_rounded_and_kept_in_range(module):
    out = module.classification_signals([1.0000001, 0.0])
    assert out["p1"] == 1.0 and out["entropy"] == 0.0
    assert module.classification_signals([0.123456789, 0.876543211])["p2"] == 0.1235


def test_detection_signals_keep_the_candidates_down_to_half_the_threshold(module):
    boxes = [[0, 0, 10, 10]] * 5
    out = module.detection_signals(boxes, [1, 1, 1, 1, 1], [0.3, 0.9, 0.2, 0.6, 0.25], 100, 100, ["car"], 0.5)
    assert out == {"scores": [0.9, 0.6, 0.3, 0.25]}  # 0.2 is under 0.25, half of 0.5


def test_detection_signals_drop_the_classes_the_project_does_not_have(module):
    boxes = [[0, 0, 10, 10]] * 5
    classes = ["car", None, "bus"]  # class 2 is not written
    out = module.detection_signals(
        boxes, [1, 2, 3, 1, 4], [0.3, 0.99, 0.6, 0.1, 0.95], 100, 100, classes, 0.5
    )
    assert out == {"scores": [0.6, 0.3]}  # class 2 is unmapped, class 4 does not exist, 0.1 is too weak


def test_detection_signals_follow_the_run_options(module):
    boxes = [[0, 0, 10, 10]] * 3
    out = module.detection_signals(
        boxes, [1, 1, 1], [0.9, 0.6, 0.3], 100, 100, ["car"], 0.5, {"max_detections": 2}
    )
    assert out == {"scores": [0.9, 0.6]}


def test_detection_signals_without_candidates_are_empty(module):
    assert module.detection_signals([], [], [], 100, 100, ["car"], 0.5) == {"scores": []}


# -- test-time augmentation (#325) ---------------------------------------------------------------------------


class _BoxAt:
    """A detector that always finds one box (with keypoints and a full mask) at the given photo pixels."""

    def __init__(self, box, points=None):
        self.box, self.points = box, points

    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, images):
        shape = tuple(images[0].shape)
        out = {
            "boxes": torch.tensor([self.box]),
            "labels": torch.tensor([1]),
            "scores": torch.tensor([0.8]),
            "masks": torch.ones(1, 1, *shape[1:]),
        }
        if self.points is not None:
            out["keypoints"] = torch.tensor([self.points])
        return [out]


def _detector_run(module, model, task="detection", pairs=None):
    return module.Inference(task, model, None, "cpu", 0, "", flip=True, pairs=pairs, iou=0.5)


def test_tta_on_a_symmetric_input_does_not_change_a_centred_box(module):
    """The acceptance test of #325: a flip TTA on a symmetric image leaves the box where it was."""
    if torch is None:
        pytest.skip("needs torch")
    image = Image.new("RGB", (400, 200), (90, 90, 90))
    model = _BoxAt([150.0, 35.0, 250.0, 45.0])  # symmetric about the vertical middle line
    run = _detector_run(module, model, "instance")
    plain = module.infer(run, image)
    merged = module.infer_views(run, image)
    assert merged["boxes"] == [pytest.approx(plain["boxes"][0])]
    assert merged["scores"] == [pytest.approx(plain["scores"][0])] and merged["labels"] == [1]
    assert merged["masks"][0].all() and merged["masks"][0].shape == plain["masks"][0].shape


def test_tta_halves_an_off_centre_box_only_one_view_agrees_with(module):
    if torch is None:
        pytest.skip("needs torch")
    run = _detector_run(module, _BoxAt([10.0, 35.0, 30.0, 45.0]))
    merged = module.infer_views(run, Image.new("RGB", (400, 200)))
    assert sorted(merged["boxes"]) == [pytest.approx([10, 35, 30, 45]), pytest.approx([370, 35, 390, 45])]
    assert merged["scores"] == pytest.approx([0.4, 0.4])


def test_tta_swaps_the_left_and_right_keypoints_back(module):
    if torch is None:
        pytest.skip("needs torch")
    # a centred box whose point 0 (left) is at x=180 and point 1 (right) at x=220, on any photo
    model = _BoxAt([150.0, 35.0, 250.0, 45.0], [[180.0, 40.0, 1.0], [220.0, 40.0, 1.0]])
    image = Image.new("RGB", (400, 200))
    swapped = module.infer_views(_detector_run(module, model, "keypoints", [[0, 1]]), image)
    assert swapped["keypoints"][0] == [pytest.approx([180, 40, 1]), pytest.approx([220, 40, 1])]
    # without swapping, the mirrored left point would land on the right one: both averaged to the middle
    kept = module.infer_views(_detector_run(module, model, "keypoints", []), image)
    assert kept["keypoints"][0] == [pytest.approx([200, 40, 1]), pytest.approx([200, 40, 1])]


class _ConstantSegmenter:
    """A segmentation network whose logits are the same at every pixel (class 1 wins)."""

    def __call__(self, batch):
        logits = torch.zeros(1, 3, *batch.shape[-2:])
        logits[:, 1] = 2.0
        return {"out": logits}


def test_tta_of_semantic_logits_on_a_flip_invariant_answer_equals_plain_inference(module):
    if torch is None:
        pytest.skip("needs torch")
    run = module.Inference(
        "semantic", _ConstantSegmenter(), None, "cpu", 16, "stretch", None, (0, 0, 0), (1, 1, 1)
    )
    image = Image.new("RGB", (30, 20), (10, 200, 10))
    plain = module.infer(run, image)
    run.flip = True
    merged = module.infer_views(run, image)
    assert torch.allclose(merged["logits"], plain["logits"])
    assert (merged["classes_map"] == plain["classes_map"]).all() and (merged["classes_map"] == 1).all()
    assert np.allclose(merged["confidence"], plain["confidence"])


def test_flips_decides_where_the_augmentation_runs(module):
    class Native:
        native_tta, augment = True, False

    engine = Native()
    assert module.flips(True, "detection", engine, None) is False and engine.augment is True
    assert module.flips(False, "detection", None, None) is False
    assert module.flips(True, "regression", None, None) is False  # a value has no mirror image
    assert module.flips(True, "classification", None, None) is True
    assert module.flips(True, "keypoints", None, []) is True  # defined, no point has a twin
    with pytest.raises(ValueError, match="left/right"):
        module.flips(True, "keypoints", None, None)


def test_a_classification_with_tta_on_a_symmetric_image_equals_plain_inference(
    module, tmp_path, capsys, monkeypatch
):
    """A small untrained classifier end to end: one-colour images are their own mirror image."""
    monkeypatch.syspath_prepend(str(WORKERS))
    checkpoint, build, spec = classification_spec(tmp_path, True)
    model, _head = load_worker("classification").build_model(build, False)
    torch.save({"state_dict": model.state_dict(), "image_size": 32}, checkpoint)
    runs = []
    for tta in (False, True):
        module.predict({**spec, "options": {"tta": tta}})
        events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
        runs.append([e for e in events if e["event"] == "prediction"])
    for plain, merged in zip(*runs, strict=True):
        assert merged["logits"] == pytest.approx(plain["logits"], abs=1e-5)
        assert [lb["label"] for lb in merged["labels"]] == [lb["label"] for lb in plain["labels"]]
        assert merged["signals"] == plain["signals"]  # the confidence summary of the merged answer (#149)


def test_the_signals_of_a_detection_with_tta_summarise_the_merged_boxes(
    module, tmp_path, capsys, monkeypatch
):
    """#325 + #149: a box only one view found keeps half its score, and the summary sees that score."""
    if torch is None:
        pytest.skip("needs torch")
    monkeypatch.setattr(
        module.torchvision.models.detection,
        "fake_builder",
        lambda weights: _BoxAt([10.0, 35.0, 30.0, 45.0]),
        raising=False,
    )
    path = tmp_path / "a.png"
    Image.new("RGB", (400, 200)).save(path)
    public = {
        "builder": "fake_builder",
        "categories": ["bg", "car"],
        "mapping": {"car": "car"},
        "task": "detection",
    }
    items = [{"id": "i0", "path": str(path)}]
    spec = {
        "public": public,
        "task": "detection",
        "threshold": 0.3,
        "model": "m1",
        "items": items,
        "device": "cpu",
    }
    for tta, scores in ((False, [0.8]), (True, [0.4, 0.4])):
        module.predict({**spec, "options": {"tta": tta, "nms_iou": 0.5}})
        events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
        (prediction,) = [e for e in events if e["event"] == "prediction"]
        assert prediction["signals"] == {"scores": scores}


# -- tiles of large photos (#331) --------------------------------------------------------------------------


class _BrightFinder:
    """A tiny detector: the box (and mask) around the bright pixels it is shown; it remembers the sizes."""

    def __init__(self):
        self.shapes = []

    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, images):
        image = images[0]
        self.shapes.append(tuple(image.shape[1:]))
        bright = image.mean(0) > 0.5
        if not bright.any():
            empty = torch.zeros(0)
            return [
                {
                    "boxes": torch.zeros(0, 4),
                    "labels": empty.long(),
                    "scores": empty,
                    "masks": torch.zeros(0, 1, *bright.shape),
                }
            ]
        ys, xs = torch.nonzero(bright, as_tuple=True)
        box = [float(xs.min()), float(ys.min()), float(xs.max() + 1), float(ys.max() + 1)]
        return [
            {
                "boxes": torch.tensor([box]),
                "labels": torch.tensor([1]),
                "scores": torch.tensor([0.9]),
                "masks": bright.float()[None, None],
            }
        ]


def _square_photo(path, box=(120, 50, 150, 80), size=(400, 200)):
    image = Image.new("RGB", size)
    image.paste((255, 255, 255), box)
    image.save(path)
    return str(path)


def _tiled_predict(module, monkeypatch, tmp_path, capsys, finder, task="detection", **options):
    monkeypatch.setattr(
        module.torchvision.models.detection, "bright_finder", lambda weights: finder, raising=False
    )
    public = {
        "builder": "bright_finder",
        "categories": ["bg", "car"],
        "mapping": {"car": "car"},
        "task": task,
    }
    item = {"id": "i0", "path": _square_photo(tmp_path / "a.png")}
    spec = {"public": public, "task": task, "threshold": 0.3, "model": "m1", "items": [item], "device": "cpu"}
    module.predict({**spec, "options": {"nms_iou": 0.5, **options}})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    return prediction


@pytest.mark.parametrize("full", [False, True])
def test_an_object_on_the_borders_of_tiles_is_found_once_in_its_place(
    module, monkeypatch, tmp_path, capsys, full
):
    """#331: tiles of 128 px overlapping by a quarter cut the square in some and see it whole in others."""
    if torch is None:
        pytest.skip("needs torch")
    finder = _BrightFinder()
    found = _tiled_predict(
        module, monkeypatch, tmp_path, capsys, finder, tile_size=128, tile_overlap=0.25, tile_full_image=full
    )
    (label,) = found["labels"]
    assert label["bbox"] == pytest.approx([0.3, 0.25, 0.075, 0.15]) and label["label"] == "car"
    assert found["signals"] == {"scores": [0.9]}
    assert len(finder.shapes) == 8 + full  # 4 x 2 tiles, then the whole photo when asked
    assert max(finder.shapes[:8]) == (128, 128) and (finder.shapes[-1] == (200, 400)) == full


def test_an_instance_mask_cut_by_tiles_is_drawn_whole_on_the_photo(module, monkeypatch, tmp_path, capsys):
    if torch is None:
        pytest.skip("needs torch")
    found = _tiled_predict(
        module,
        monkeypatch,
        tmp_path,
        capsys,
        _BrightFinder(),
        "instance",
        tile_size=128,
        tile_full_image=False,
    )
    (label,) = found["labels"]
    mask = label["mask"]
    assert mask["size"] == [200, 400] and sum(mask["counts"][1::2]) == 30 * 30


def test_tiles_with_tta_still_find_the_object_once(module, monkeypatch, tmp_path, capsys):
    if torch is None:
        pytest.skip("needs torch")
    finder = _BrightFinder()
    found = _tiled_predict(
        module, monkeypatch, tmp_path, capsys, finder, tile_size=128, tta=True, tile_full_image=False
    )
    (label,) = found["labels"]
    assert label["bbox"] == pytest.approx([0.3, 0.25, 0.075, 0.15])
    assert len(finder.shapes) == 2 * 8  # every tile and its mirror image


def test_tiles_are_refused_for_a_model_that_cannot_be_cut(module):
    for task in ("keypoints", "classification", "semantic"):
        run = module.Inference(task, None, None, "cpu", 0, "")
        with pytest.raises(ValueError, match="detection and instance segmentation"):
            module.tile_setup(run, {"tile_size": 256}, 0.1)
    run = module.Inference("keypoints", None, None, "cpu", 0, "")
    module.tile_setup(run, {"tile_size": 0}, 0.1)  # off: nothing to refuse
    assert run.tile_size == 0
    run = module.Inference("detection", None, None, "cpu", 0, "")
    module.tile_setup(run, {"tile_size": 256, "tile_overlap": 0.1, "class_agnostic_nms": True}, 0.12)
    assert (run.tile_size, run.tile_overlap, run.tile_full, run.agnostic, run.floor) == (
        256,
        0.1,
        False,
        True,
        0.12,
    )


def test_a_small_untrained_detector_runs_on_tiles_end_to_end(module, tmp_path, capsys, monkeypatch):
    """A real (tiny, untrained) torchvision detector through the tiled path: every box lands on the photo."""
    if torch is None:
        pytest.skip("needs torch")
    monkeypatch.syspath_prepend(str(WORKERS))
    build = {
        "model": "fasterrcnn_mobilenet_v3_large_fpn",
        "family": "torchvision",
        "classes": ["a"],
        "params": {"image_size": 64},
        "start": "scratch",
    }
    model = load_worker("detection").build_model(build, False)
    checkpoint = tmp_path / "best.pt"
    torch.save({"state_dict": model.state_dict(), "image_size": 64, "resize": "letterbox"}, checkpoint)
    items = [{"id": "i0", "path": _square_photo(tmp_path / "a.png", size=(160, 100))}]
    spec = {
        "task": "detection",
        "classes": ["a"],
        "threshold": 0.001,
        "model": "m1",
        "items": items,
        "device": "cpu",
        "checkpoint": str(checkpoint),
        "worker": "detection",
        "build": build,
        "options": {"tile_size": 64, "tile_overlap": 0.2, "tile_full_image": True, "nms_iou": 0.5},
    }
    module.predict(spec)
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    for label in prediction["labels"]:
        x, y, w, h = label["bbox"]
        assert 0 <= x and 0 <= y and w > 0 and h > 0 and x + w <= 1 + 1e-6 and y + h <= 1 + 1e-6
    assert events[-1]["event"] != "error"


# -- open-vocabulary models (#625) -------------------------------------------------------------------------


class _BrightQueryFinder:
    """An open-vocabulary engine: the second query around the bright pixels of what it is shown."""

    def __init__(self):
        self.calls = 0

    def run(self, image):
        self.calls += 1
        bright = np.asarray(image).mean(-1) > 128
        if not bright.any():
            return {"boxes": [], "labels": [], "scores": [], "keypoints": None, "masks": None}
        ys, xs = np.nonzero(bright)
        box = [float(xs.min()), float(ys.min()), float(xs.max() + 1), float(ys.max() + 1)]
        return {"boxes": [box], "labels": [2], "scores": [0.9], "keypoints": None, "masks": None}


def _open_vocab_predict(module, monkeypatch, tmp_path, capsys, engine, keep=None, **options):
    asked = []
    monkeypatch.setattr(module.open_vocab, "open_engine", lambda *args: asked.append(args) or engine)
    public = {
        "builder": "owlv2:google/owlv2-base-patch16-ensemble",
        "categories": ["__background__"],
        "mapping": {},
        "task": "detection",
        "queries": ["cat", "traffic light"],
    }
    item = {"id": "i0", "path": _square_photo(tmp_path / "a.png")}
    spec = {"public": public, "task": "detection", "threshold": 0.3, "model": "m2", "items": [item]}
    module.predict({**spec, "device": "cpu", "keep": keep, "options": {"nms_iou": 0.5, **options}})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    return prediction, asked


@pytest.mark.parametrize(
    "options", [{}, {"tta": True}, {"tile_size": 128, "tile_overlap": 0.25, "tile_full_image": True}]
)
def test_an_open_vocabulary_model_writes_the_query_it_found(module, monkeypatch, tmp_path, capsys, options):
    """#625: the queries are the classes; TTA (#325) and tiles (#331) run the engine like any other."""
    if torch is None:
        pytest.skip("needs torch")
    engine = _BrightQueryFinder()
    found, asked = _open_vocab_predict(module, monkeypatch, tmp_path, capsys, engine, **options)
    (label,) = found["labels"]
    assert label["label"] == "traffic light" and label["model"] == "m2" and label["score"] == 0.9
    assert label["bbox"] == pytest.approx([0.3, 0.25, 0.075, 0.15]) and found["signals"] == {"scores": [0.9]}
    builder, queries, device, floor, groups = asked[0]
    assert builder.startswith("owlv2:") and queries == ["cat", "traffic light"] and device == "cpu"
    assert groups == [0, 1]  # an older spec without query_classes: each query is its class
    assert floor == pytest.approx(0.3 * module.SIGNAL_FLOOR)  # candidates for the confidence summary too
    assert (
        engine.calls == {0: 1, 1: 2, 3: 9}[len(options)]
    )  # the photo, its mirror, or 4 x 2 tiles + the photo


def test_an_open_vocabulary_model_drops_the_classes_not_chosen(module, monkeypatch, tmp_path, capsys):
    if torch is None:
        pytest.skip("needs torch")
    found, _ = _open_vocab_predict(module, monkeypatch, tmp_path, capsys, _BrightQueryFinder(), keep=["cat"])
    assert found["labels"] == []


def test_a_tiny_owl_vit_pre_annotates_with_the_project_classes(module, monkeypatch, tmp_path, capsys):
    """#625, end to end in the worker with a real (tiny, random) OWL-ViT built from a configuration."""
    if torch is None or module.open_vocab.transformers is None:
        pytest.skip("needs torch and transformers")
    torch.manual_seed(0)  # random tiny weights: some draws find nothing above the floor
    model, processor = tiny_owl(module.open_vocab)
    asked = []
    monkeypatch.setattr(
        module.open_vocab,
        "open_engine",
        lambda builder, queries, device, floor, groups: (
            asked.append(queries)
            or module.open_vocab.OpenVocabEngine(model, processor, "owlvit", queries, floor, groups)
        ),
    )
    public = {"builder": "owlvit:x", "categories": ["__background__"], "mapping": {}, "task": "detection"}
    item = {"id": "i0", "path": _square_photo(tmp_path / "a.png")}
    spec = {"public": {**public, "queries": ["cat", "dog"]}, "task": "detection", "threshold": 0.001}
    module.predict({**spec, "model": "m1", "items": [item], "device": "cpu", "options": {"tta": True}})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    assert asked == [["cat", "dog"]] and prediction["labels"]
    assert {lb["label"] for lb in prediction["labels"]} <= {"cat", "dog"} and prediction["signals"]["scores"]


def test_several_texts_of_a_class_find_objects_of_that_class(module, monkeypatch, tmp_path, capsys):
    """#625: the engine is told the class of each text, and the labels are the classes, never the texts."""
    if torch is None:
        pytest.skip("needs torch")
    asked = []
    monkeypatch.setattr(
        module.open_vocab, "open_engine", lambda *args: asked.append(args) or _BrightQueryFinder()
    )
    public = {
        "builder": "owlv2:google/owlv2-base-patch16-ensemble",
        "categories": ["__background__"],
        "mapping": {},
        "task": "detection",
        "queries": ["cat", "a sleeping cat", "a traffic light on a pole"],
        "query_classes": ["cat", "cat", "traffic light"],
    }
    item = {"id": "i0", "path": _square_photo(tmp_path / "a.png")}
    spec = {"public": public, "task": "detection", "threshold": 0.3, "model": "m2", "items": [item]}
    module.predict({**spec, "device": "cpu", "keep": None, "options": {}})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    assert asked[0][1] == public["queries"] and asked[0][4] == [0, 0, 1]
    assert [lb["label"] for lb in prediction["labels"]] == ["traffic light"]  # class 2, not the second text


def test_a_tiny_owl_vit_writes_the_class_of_each_text(module, tmp_path, capsys, monkeypatch):
    """#625, end to end with a real (tiny, random, seeded) OWL-ViT: three texts, two classes."""
    if torch is None or module.open_vocab.transformers is None:
        pytest.skip("needs torch and transformers")
    torch.manual_seed(0)
    model, processor = tiny_owl(module.open_vocab)
    monkeypatch.setattr(
        module.open_vocab,
        "open_engine",
        lambda builder, queries, device, floor, groups: module.open_vocab.OpenVocabEngine(
            model, processor, "owlvit", queries, floor, groups
        ),
    )
    public = {
        "builder": "owlvit:x",
        "categories": ["__background__"],
        "mapping": {},
        "task": "detection",
        "queries": ["cat", "a cat", "dog"],
        "query_classes": ["cat", "cat", "dog"],
    }
    item = {"id": "i0", "path": _square_photo(tmp_path / "a.png")}
    spec = {"public": public, "task": "detection", "threshold": 0.001, "model": "m1", "items": [item]}
    module.predict({**spec, "device": "cpu", "options": {}})
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    (prediction,) = [e for e in events if e["event"] == "prediction"]
    assert prediction["labels"] and {lb["label"] for lb in prediction["labels"]} <= {"cat", "dog"}
