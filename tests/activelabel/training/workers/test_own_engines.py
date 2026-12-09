"""Tests of ``workers/own_engines.py``."""

import types

import pytest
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
