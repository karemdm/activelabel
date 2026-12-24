"""Tests of ``workers/own_engines.py``."""

import types

import numpy as np
import pytest
from PIL import Image
from worker_loader import load_worker


@pytest.fixture(scope="module")
def own_engines():
    return load_worker("own_engines")


FLOAT, INT = "tensor(float)", "tensor(int64)"


def outputs_of(*shapes, kind=FLOAT):
    return [types.SimpleNamespace(name=f"o{i}", shape=s, type=kind) for i, s in enumerate(shapes)]


def test_box_roles_by_names_or_by_shapes(own_engines):
    named = [types.SimpleNamespace(name=n, shape=[None], type=FLOAT) for n in ("scores", "labels", "boxes")]
    assert own_engines.box_roles(named) == {"boxes": 2, "labels": 1, "scores": 0}
    unnamed = [*outputs_of([None, 4]), *outputs_of([None], kind=INT), *outputs_of([None], [None, 17, 3])]
    assert own_engines.box_roles(unnamed) == {"boxes": 0, "labels": 1, "scores": 2, "keypoints": 3}
    assert (
        own_engines.box_roles(unnamed[:2]) is None and own_engines.box_roles([*unnamed, unnamed[0]]) is None
    )


def test_onnx_layouts_and_the_unknown_ones(own_engines):
    assert own_engines.onnx_layout(outputs_of([1, 5]), {"names": "{0: 'a'}"}) == "ultralytics"
    assert own_engines.onnx_layout(outputs_of(["n", 5]), {}) == "logits"
    assert own_engines.onnx_layout(outputs_of([1, 3, 8, 8]), {}) == "map"
    assert own_engines.onnx_layout(outputs_of([1, 37, 8400], [1, 32, 160, 160]), {}) == "yolo"
    with pytest.raises(ValueError, match=r"ONNX layouts.*\[\[1, 2, 3, 4, 5\]\]"):
        own_engines.onnx_layout(outputs_of([1, 2, 3, 4, 5]), {})


def test_yolo_layout_counts_the_categories_of_the_column_layout(own_engines):
    assert own_engines.yolo_layout(outputs_of([1, 84, 8400]), 0) == ("detection", 80)
    assert own_engines.yolo_layout(outputs_of([1, 116, 8400], [1, 32, 160, 160]), 0) == ("instance", 80)
    assert own_engines.yolo_layout(outputs_of([1, 56, 8400]), 17) == ("detection", 1)
    assert own_engines.yolo_layout(outputs_of([1, 300, 6]), 0) == (
        "detection",
        None,
    )  # end-to-end rows: not told


def test_metadata_input_reads_what_an_activelabel_export_records(own_engines):
    meta = {"resize": "letterbox", "image_size": "224", "mean": "[0.5, 0.5, 0.5]", "std": "[]"}
    assert own_engines.metadata_input(meta) == {"resize": "letterbox", "size": 224, "mean": [0.5, 0.5, 0.5]}
    assert own_engines.metadata_input({"resize": "other", "image_size": "x", "mean": "{"}) == {}


class _Session:
    """An onnxruntime session of a keypoint detector: one person, two points, their scores as logits."""

    def get_inputs(self):
        return [types.SimpleNamespace(name="images", shape=[1, 3, 64, 64])]

    def run(self, names, feed):
        points = np.array([[[10.0, 20.0, 1.0], [30.0, 40.0, 1.0]]], dtype="float32")
        logits = np.array([[3.0, -3.0]], dtype="float32")
        boxes = np.array([[0.0, 0.0, 50.0, 50.0]], dtype="float32")
        return [boxes, np.array([1]), np.array([0.9], dtype="float32"), points, logits]


def test_an_onnx_keypoint_detector_gives_each_point_its_confidence(own_engines):
    """#1939: the third value of a point is the sigmoid of its ``keypoints_scores``, not torchvision's 1."""
    names = ("boxes", "labels", "scores", "keypoints", "keypoints_scores")
    outputs = [types.SimpleNamespace(name=n, shape=[None], type=FLOAT) for n in names]
    roles = own_engines.box_roles(outputs)
    assert roles["keypoints_scores"] == 4
    settings = {"size": 64, "mean": (0, 0, 0), "std": (1, 1, 1), "resize": "stretch"}
    engine = own_engines.BoxesEngine(_Session(), roles, "keypoints", settings, 0.5)
    points = engine.run(Image.new("RGB", (64, 64)))["keypoints"][0]
    assert [p[2] for p in points] == pytest.approx([0.9526, 0.0474], abs=1e-4)
    without = own_engines.BoxesEngine(
        _Session(), {k: v for k, v in roles.items() if k != "keypoints_scores"}, "keypoints", settings, 0.5
    )
    assert [p[2] for p in without.run(Image.new("RGB", (64, 64)))["keypoints"][0]] == [1.0, 1.0]


def test_a_yolo_network_reads_photos_with_the_resize_it_was_trained_with(own_engines):
    seen = []
    rows = np.array([[[2.0, 2.0, 6.0, 6.0, 0.9, 0.0]]], dtype="float32")
    photo = Image.new("RGB", (40, 20), (255, 255, 255))
    forward = lambda a: seen.append(a) or rows  # noqa: E731 - keeps each input it is given
    stretched = own_engines.YoloEngine(forward, "detection", 1, 8, 0, 0.5, None, "stretch")
    assert stretched.policy == "stretch"
    assert stretched.run(photo)["boxes"] == [[10.0, 5.0, 30.0, 15.0]]
    assert seen[-1].min() == 1.0  # the whole input is the photo: no letterbox band
    boxed = own_engines.YoloEngine(forward, "detection", 1, 8, 0, 0.5)
    assert boxed.policy == "letterbox" and boxed.run(photo)["boxes"] == [[10.0, 0.0, 30.0, 20.0]]
    assert seen[-1].min() < 1.0  # the gray bands above and below the photo
    assert own_engines.YoloEngine(lambda a: a, "classification", 2, 8, 0, 0.5, None, "letterbox").policy == (
        "center_crop"
    )


def test_a_pytorch_yolo_network_reads_ultralytics_minimum_rectangle(own_engines):
    seen = []
    rows = np.array([[[8.0, 4.0, 24.0, 12.0, 0.9, 0.0]]], dtype="float32")
    photo = Image.new("RGB", (40, 20), (255, 255, 255))
    forward = lambda a: seen.append(a) or rows  # noqa: E731 - keeps each input it is given
    engine = own_engines.YoloEngine(forward, "detection", 1, 64, 0, 0.5, None, "letterbox", 32)
    # 64 x 32 input, no band; Ultralytics' scale_boxes: (box - pad 0) / 1.6
    assert engine.run(photo)["boxes"] == [pytest.approx([5.0, 2.5, 15.0, 7.5])]
    assert seen[-1].shape == (1, 3, 32, 64) and seen[-1].min() == 1.0
    square = own_engines.YoloEngine(forward, "detection", 1, 64, 0, 0.5, None, "letterbox")
    assert square.run(photo)["boxes"] == [pytest.approx([5.0, 0.0, 15.0, 0.0])]  # 16 rows of gray above
    assert seen[-1].shape == (1, 3, 64, 64) and seen[-1][0, 0, 0, 0] == pytest.approx(114 / 255)
    protos = engine.square_protos(np.arange(8 * 16, dtype="float32").reshape(1, 1, 8, 16), (0, 16))
    assert tuple(protos.shape) == (1, 1, 16, 16) and float(protos[0, 0, 0, 3]) == 3.0  # edge rows repeated
