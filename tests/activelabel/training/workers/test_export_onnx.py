"""The export worker (#326, #661): ONNX and TorchScript of each family, checked against PyTorch.

Small networks with random weights: nothing is downloaded. Each exported file is run on an image where the
network finds objects and on one where it finds none, and its outputs are compared with PyTorch's. The
TorchScript checks need only torch; the ONNX ones need onnx (skipped without it) and compare with ONNX
Runtime when onnxruntime is installed (skipped without it: it is not part of the training environment).
``TOLERANCE`` and ``PIXEL_TOLERANCE`` are the largest differences accepted (docs/TRAINING.md, Export).
"""

import json
import sys
from types import SimpleNamespace

import numpy as np
import pytest
from tiny_hf import tiny_detr, tiny_mask2former, tiny_rtdetr, tiny_segformer
from worker_loader import load_worker

try:
    import onnxruntime
except ImportError:  # not part of the training environment: the ONNX files are then only checked
    onnxruntime = None

TOLERANCE = 1e-2  # absolute: logits, scores and mask probabilities
PIXEL_TOLERANCE = 0.1  # boxes and keypoints, in pixels of the input
PIXEL_OUTPUTS = ("boxes", "keypoints")
SIZE = 128
CLASSES = ["a", "b"]


@pytest.fixture(scope="module")
def module():
    return load_worker("export_onnx")


@pytest.fixture(scope="module")
def det():
    return load_worker("detection")


@pytest.fixture(scope="module")
def seg():
    return load_worker("segmentation")


@pytest.fixture(scope="module")
def hf():
    worker = load_worker("hf_models")
    if worker.transformers is None:
        pytest.skip("transformers is not installed")
    return worker


@pytest.fixture(scope="module")
def ort():
    """ONNX Runtime, or None (the ONNX files are then only written and checked by ``onnx.checker``)."""
    return onnxruntime


# -- comparing outputs ----------------------------------------


def arrays(out):
    """The outputs of a module or a session as a list of float64 arrays."""
    items = out if isinstance(out, list | tuple) else [out]
    return [np.asarray(x.detach().numpy() if hasattr(x, "detach") else x, dtype=np.float64) for x in items]


def assert_close(ref, got, names, detections):
    """Each output of ``got`` within the tolerance of ``ref``; detections are paired one to one first.

    Random weights give many detections with almost the same score, whose order may differ: each
    reference detection is paired with the closest box of the same label among those not paired yet.
    """
    assert len(ref) == len(got) == len(names)
    pairs = None
    if detections:
        assert len(ref[0]) == len(got[0]), f"{len(ref[0])} detections in PyTorch, {len(got[0])} exported"
        free, pairs = set(range(len(got[0]))), []
        for i in range(len(ref[0])):
            same = [j for j in free if got[1][j] == ref[1][i]]
            assert same, f"detection {i} has no match"
            j = min(same, key=lambda k: float(np.abs(got[0][k] - ref[0][i]).max()))
            free.discard(j)
            pairs.append(j)
    for name, r, g in zip(names, ref, got, strict=True):
        if pairs is not None:
            g = g[pairs]
        limit = PIXEL_TOLERANCE if name in PIXEL_OUTPUTS else TOLERANCE
        assert r.size == 0 or float(np.abs(r - g).max()) < limit, (name, float(np.abs(r - g).max()))


def split_threshold(model, holder, torch, plain=True):
    """Set a score threshold that one image passes and another does not, far from every score.

    The images are random, and also plain (one value) when ``plain``. The threshold is the middle of the
    widest gap between the scores, so that float rounding cannot move a detection across it.

    Returns:
        ``(busy, empty)`` images.
    """
    generator = torch.Generator().manual_seed(1)
    images = [torch.rand(3, SIZE, SIZE, generator=generator) for _ in range(4)]
    images += [torch.full((3, SIZE, SIZE), v) for v in (0.0, 0.5, 1.0) if plain]
    holder.score_thresh = 0.0
    with torch.no_grad():
        scores = [model([x])[0]["scores"].tolist() for x in images]
    tops = [max(s, default=0.0) for s in scores]
    low, high = min(tops), max(tops)
    inside = sorted({v for s in scores for v in s if low <= v <= high})
    gap, cut = max((b - a, (a + b) / 2) for a, b in zip(inside, inside[1:], strict=False))
    assert gap > 2e-4, "the scores do not depend enough on the image"
    holder.score_thresh = cut
    return images[tops.index(high)], images[tops.index(low)]


def calibrate(model, torch):
    """Give the batch norms of a random network the statistics of random images, so its scores vary."""
    norms = [m for m in model.modules() if isinstance(m, torch.nn.BatchNorm2d)]
    for norm in norms:
        norm.reset_running_stats()
        norm.momentum = None  # one batch gives its exact statistics
    model.train()
    with torch.no_grad():
        model.backbone(torch.rand(4, 3, SIZE, SIZE, generator=torch.Generator().manual_seed(2)))
    model.eval()


def check_exports(module, ort, tmp_path, model, task, inputs, torch, checkpoint=None):
    """Export ``model`` to TorchScript and ONNX and compare both with PyTorch on ``inputs``."""
    net, example, axes = module.graph_of(model, task, SIZE, checkpoint)
    meta = module.onnx_metadata({}, SIZE, "letterbox", task)
    names = module.OUTPUTS[task]
    detections = task in module.DETECTION_KINDS
    with torch.no_grad():
        expected = [arrays(net(x)) for x in inputs]
    if detections:
        assert len(expected[0][0]) > 0 and len(expected[1][0]) == 0  # one image with objects, one without
    script = tmp_path / f"{task}.torchscript"
    module.write_torchscript(net, example, meta, script)
    loaded = torch.jit.load(str(script))
    with torch.no_grad():
        for x, ref in zip(inputs, expected, strict=True):
            assert_close(ref, arrays(loaded(x)), names, detections)
    if module.onnx is None:
        return
    path = tmp_path / f"{task}.onnx"
    module.write_onnx(net, example, axes, task, path)
    module.finish_onnx(path, meta)
    if ort is None:
        return
    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    name = session.get_inputs()[0].name
    assert [o.name for o in session.get_outputs()] == list(names)
    assert session.get_modelmeta().custom_metadata_map["task"] == task
    for x, ref in zip(inputs, expected, strict=True):
        assert_close(ref, arrays(session.run(None, {name: x.numpy()})), names, detections)


def save_checkpoint(torch, model, path, **meta):
    torch.save({"state_dict": model.state_dict(), "classes": CLASSES, **meta}, path)


# -- pure parts ----------------------------------------


def test_export_worker_key_check(module):
    module.check_keys(["backbone.bn1.num_batches_tracked"], ["aux_classifier.4.weight"])
    with pytest.raises(ValueError, match="do not match"):
        module.check_keys(["head.weight"], [])
    with pytest.raises(ValueError, match="do not match"):
        module.check_keys([], ["extra.weight"])
    assert module.KINDS == ("classification", "semantic", "regression", "detection", "instance", "keypoints")


def test_metadata_and_input_of_each_kind(module):
    plain = module.onnx_metadata({"mean": [0.5], "std": [0.2]}, 224, "stretch")
    assert plain == {"resize": "stretch", "image_size": "224", "mean": "[0.5]", "std": "[0.2]"}
    meta = module.onnx_metadata({}, 640, "letterbox", "keypoints")
    assert meta["mean"] == "[]" and meta["task"] == "keypoints"
    assert json.loads(meta["outputs"]) == ["boxes", "labels", "scores", "keypoints", "keypoints_scores"]
    named = module.onnx_metadata({}, 224, "stretch", "classification", ["cat", "dog"])
    assert json.loads(named["classes"]) == ["cat", "dog"] and json.loads(named["output_classes"]) == [
        "cat",
        "dog",
    ]
    assert module.input_shape("detection", 640) == {"image": ["3", "640", "640"]}
    assert module.input_shape("semantic", 512) == {"images": ["batch", "3", "512", "512"]}


def test_each_index_of_the_outputs_names_its_class(module):
    assert module.output_classes("classification", ["a", "b"]) == ["a", "b"]
    assert module.output_classes("semantic", ["a", "b"]) == ["background", "a", "b"]
    assert module.output_classes("detection", ["a"]) == ["background", "a"]  # label 1 is the first class
    assert module.output_classes("detection", ["a"], "ultralytics") == ["a"]  # Ultralytics counts from 0


def test_an_ultralytics_onnx_file_loses_its_local_paths_and_gets_the_classes(module, tmp_path):
    onnx = pytest.importorskip("onnx")
    node = onnx.helper.make_node("Identity", ["x"], ["y"])
    value = onnx.helper.make_tensor_value_info
    graph = onnx.helper.make_graph(
        [node], "g", [value("x", onnx.TensorProto.FLOAT, [1])], [value("y", onnx.TensorProto.FLOAT, [1])]
    )
    model = onnx.helper.make_model(graph)
    for key, text in {
        "description": "Ultralytics YOLO26n model trained on C:\\Users\\someone\\AppData\\tmp\\data.yaml",
        "names": "{0: 'a', 1: 'b'}",
        "args": "{'data': '/home/someone/run/data.yaml'}",
        "license": "AGPL-3.0 License (https://ultralytics.com/license)",
        "notes": f"in {tmp_path}",
        "task": "segment",
    }.items():
        entry = model.metadata_props.add()
        entry.key, entry.value = key, text
    path = tmp_path / "model.onnx"
    onnx.save(model, str(path))
    module.clean_ultralytics_onnx(path, {"classes": '["a", "b"]', "task": "instance"}, [str(tmp_path)])
    meta = {entry.key: entry.value for entry in onnx.load(str(path)).metadata_props}
    assert meta == {
        "description": module.ULTRALYTICS_DESCRIPTION,
        "names": "{0: 'a', 1: 'b'}",
        "license": "AGPL-3.0 License (https://ultralytics.com/license)",
        "classes": '["a", "b"]',
        "task": "segment",  # Ultralytics reads its own task back
    }


def test_an_ultralytics_torchscript_file_gets_the_activelabel_metadata_without_local_paths(module, tmp_path):
    torch = module.torch
    path = tmp_path / "model.part"
    config = {
        "description": "Ultralytics YOLO26n model trained on C:\\Users\\someone\\AppData\\tmp\\data.yaml",
        "names": {"0": "a"},
        "args": {"data": "/home/someone/run/data.yaml"},
        "imgsz": [320, 320],
    }
    torch.jit.save(
        torch.jit.script(torch.nn.Identity()), str(path), _extra_files={"config.txt": json.dumps(config)}
    )
    module.clean_ultralytics_torchscript(path, {"resize": "letterbox", "classes": '["a"]'}, [str(tmp_path)])
    extra = {"config.txt": "", "activelabel.json": ""}
    loaded = torch.jit.load(str(path), _extra_files=extra)
    assert json.loads(extra["activelabel.json"]) == {"resize": "letterbox", "classes": '["a"]'}
    kept = json.loads(extra["config.txt"])
    assert kept == {"description": module.ULTRALYTICS_DESCRIPTION, "names": {"0": "a"}, "imgsz": [320, 320]}
    assert float(loaded(torch.ones(2)).sum()) == 2.0


def stopped_check(*args, **kwargs):
    raise KeyboardInterrupt


def test_a_check_that_stops_leaves_no_final_file(module, tmp_path, monkeypatch):
    worker = SimpleNamespace(export_weights=fake_export_weights, check_onnx=stopped_check)
    monkeypatch.setitem(sys.modules, "fake_yolo_stop", worker)
    monkeypatch.setattr(module, "clean_ultralytics_onnx", lambda *args: None)
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "output": str(tmp_path / "model.onnx"),
        "worker": "fake_yolo_stop",
        "task": "detection",
        "build": {"model": "yolo11n", "family": "ultralytics", "classes": ["a"], "params": {}},
    }
    with pytest.raises(KeyboardInterrupt):
        module.export(spec)
    assert sorted(p.name for p in tmp_path.iterdir()) == [], "no final file, no .part, no checking file"


def test_an_error_event_carries_the_code_the_interface_translates(module, tmp_path, capsys):
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"task": "anomaly", "output": "x", "build": {"params": {}}}), encoding="utf-8")
    assert module.main(["export_onnx.py", str(spec)]) == 1
    event = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert event["code"] == "export_task_unavailable" and event["params"] == {"task": "anomaly"}


def test_emit_writes_one_json_line(module, capsys):
    module.emit("log", message="hi")
    assert capsys.readouterr().out.strip() == '{"event": "log", "message": "hi"}'


def test_main_reports_a_bad_spec_as_an_error_event(module, tmp_path, capsys):
    assert module.main(["export_onnx.py", str(tmp_path / "missing.json")]) == 1
    assert '"event": "error"' in capsys.readouterr().out


def test_export_refuses_other_kinds_and_formats(module):
    spec = {"task": "anomaly", "output": "x", "build": {"params": {}}}
    with pytest.raises(ValueError, match="anomaly models is not available"):
        module.export(spec)
    with pytest.raises(ValueError, match="Unknown export format"):
        module.export({**spec, "task": "detection", "format": "tflite"})


def test_finishing_the_onnx_file_needs_the_onnx_package(module, monkeypatch, tmp_path):
    monkeypatch.setattr(module, "onnx", None)
    with pytest.raises(ImportError, match="onnx is not installed"):
        module.finish_onnx(tmp_path / "model.part", {})


def test_float64_sampling_grids_are_cast_to_float32(module):
    if module.onnx is None:
        pytest.skip("onnx is not installed")
    onnx = module.onnx
    helper, types = onnx.helper, onnx.TensorProto
    nodes = [
        helper.make_node("Cast", ["g"], ["grid"], to=types.DOUBLE),
        helper.make_node("GridSample", ["x", "grid"], ["y"]),
        helper.make_node("GridSample", ["x", "g"], ["z"]),
    ]
    graph = helper.make_graph(
        nodes,
        "g",
        [
            helper.make_tensor_value_info("x", types.FLOAT, [1, 1, 4, 4]),
            helper.make_tensor_value_info("g", types.FLOAT, [1, 2, 2, 2]),
        ],
        [
            helper.make_tensor_value_info("y", types.FLOAT, None),
            helper.make_tensor_value_info("z", types.FLOAT, None),
        ],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    assert module.float_grids(model) == 1  # only the float64 grid
    ops = [n.op_type for n in model.graph.node]
    assert (
        ops == ["Cast", "Cast", "GridSample", "GridSample"] and model.graph.node[2].input[1] == "grid_float"
    )


# -- torchvision detectors (#326) ----------------------------------------


@pytest.mark.parametrize(
    ("model_id", "task"),
    [
        ("fasterrcnn_mobilenet_v3_large_fpn", "detection"),
        ("ssdlite320_mobilenet_v3_large", "detection"),
        ("maskrcnn_resnet50_fpn", "instance"),
        ("keypointrcnn_resnet50_fpn", "keypoints"),
    ],
)
def test_torchvision_detectors_export_with_and_without_objects(module, det, ort, tmp_path, model_id, task):
    torch = det.torch
    torch.manual_seed(0)
    spec = {"model": model_id, "classes": CLASSES, "params": {"image_size": SIZE}, "start": "scratch"}
    model = det.build_model({**spec, "num_keypoints": 3}, False).eval()
    holder = model.roi_heads if hasattr(model, "roi_heads") else model
    calibrate(model, torch)
    if hasattr(model, "rpn"):  # fewer proposals and detections: the same graph, a faster test on the CPU
        model.rpn._pre_nms_top_n["testing"], model.rpn._post_nms_top_n["testing"] = 200, 50
        holder.detections_per_img = 20
    busy, empty = split_threshold(model, holder, torch)
    check_exports(module, ort, tmp_path, model, task, [busy, empty], torch)


# -- transformers and smp models (#326, #661) ----------------------------------------


@pytest.mark.parametrize(
    ("arch", "task", "build"),
    [
        ("detr", "detection", tiny_detr),
        ("rtdetr", "detection", tiny_rtdetr),
        ("mask2former", "instance", tiny_mask2former),
    ],
)
def test_transformers_detectors_export_with_and_without_objects(module, hf, ort, tmp_path, arch, task, build):
    torch = hf.torch
    torch.manual_seed(0)
    # ImageNet input (RT-DETR's own is 0..1) spreads the scores of a tiny random network enough to split them
    model = hf.HfDetector(build(hf), arch, imagenet=True).eval()
    # Mask2Former's masks of a plain gray image sit on the 0.5 border, where float rounding moves its boxes
    busy, empty = split_threshold(model, model, torch, plain=arch != "mask2former")
    check_exports(module, ort, tmp_path, model, task, [busy, empty], torch)


def test_segformer_export_round_trip_through_the_segmentation_worker(
    module, seg, hf, ort, tmp_path, monkeypatch
):
    """#661: a SegFormer of the transformers family, saved and exported as the app does, matches PyTorch."""
    torch = seg.torch
    torch.manual_seed(0)
    monkeypatch.setattr(seg.hf_models, "build_network", lambda model_id, n, pretrained: tiny_segformer(hf, n))
    build = {"model": "segformer:nvidia/mit-b0", "family": "transformers", "classes": CLASSES, "params": {}}
    model = seg.build_model(build, False).eval()
    meta = {"image_size": 64, "resize": "letterbox", "mean": list(seg.MEAN), "std": list(seg.STD)}
    save_checkpoint(torch, model, tmp_path / "best.pt", **meta)
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "worker": seg.__name__,
        "task": "semantic",
        "build": {**build, "start": "transfer"},
    }
    x = torch.rand(2, 3, 64, 64)
    with torch.no_grad():
        expected = model(x)["out"].numpy()

    info = module.export({**spec, "format": "torchscript", "output": str(tmp_path / "model.torchscript")})
    assert info["inputs"] == {"images": ["batch", "3", "64", "64"]} and info["opset"] is None
    assert info["outputs"] == ["logits"] and info["resize"] == "letterbox"
    extra = {"activelabel.json": ""}
    loaded = torch.jit.load(str(tmp_path / "model.torchscript"), _extra_files=extra)
    stored = json.loads(extra["activelabel.json"])
    assert stored["image_size"] == "64" and json.loads(stored["mean"]) == list(seg.MEAN)
    with torch.no_grad():
        got = loaded(x).numpy()
    assert float(np.abs(got - expected).max()) < TOLERANCE

    if module.onnx is None:
        pytest.skip("onnx is not installed")
    info = module.export({**spec, "output": str(tmp_path / "model.onnx")})
    assert info["opset"] == module.OPSET and not (tmp_path / "model.part").exists()
    props = {p.key: p.value for p in module.onnx.load(str(tmp_path / "model.onnx")).metadata_props}
    assert props["resize"] == "letterbox" and json.loads(props["std"]) == list(seg.STD)
    if ort is None:
        pytest.skip("onnxruntime is not installed")
    session = ort.InferenceSession(str(tmp_path / "model.onnx"), providers=["CPUExecutionProvider"])
    assert float(np.abs(session.run(None, {"images": x.numpy()})[0] - expected).max()) < TOLERANCE


def test_smp_unet_export_matches_pytorch(module, seg, ort, tmp_path):
    """#661: a U-Net of segmentation_models_pytorch (random weights) exported to both formats."""
    pytest.importorskip("segmentation_models_pytorch", reason="smp is not installed")
    torch = seg.torch
    torch.manual_seed(0)
    model = seg.build_model({"model": "Unet:resnet34", "family": "smp", "classes": CLASSES}, False).eval()
    check_exports(
        module,
        ort,
        tmp_path,
        model,
        "semantic",
        [torch.rand(1, 3, SIZE, SIZE), torch.rand(2, 3, SIZE, SIZE)],
        torch,
    )


def test_a_classifier_exports_from_its_checkpoint(module, tmp_path):
    classification = load_worker("classification")
    torch = classification.torch
    build = {"model": "resnet18", "family": "torchvision", "classes": CLASSES, "params": {"image_size": 64}}
    model = classification.build_model(build, False)[0].eval()
    save_checkpoint(torch, model, tmp_path / "best.pt", image_size=64, mean=[0.5] * 3, std=[0.25] * 3)
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "output": str(tmp_path / "model.torchscript"),
        "format": "torchscript",
        "worker": classification.__name__,
        "task": "classification",
        "build": {**build, "start": "scratch"},
    }
    info = module.export(spec)
    assert info["resize"] == "stretch" and info["image_size"] == 64  # a checkpoint without a policy
    assert info["mean"] == [0.5] * 3 and info["std"] == [0.25] * 3
    extra = {"activelabel.json": ""}
    loaded = torch.jit.load(spec["output"], _extra_files=extra)
    stored = json.loads(extra["activelabel.json"])
    assert stored["task"] == "classification" and json.loads(stored["std"]) == [0.25] * 3
    assert json.loads(stored["classes"]) == CLASSES and json.loads(stored["output_classes"]) == CLASSES
    x = torch.rand(3, 3, 64, 64)
    with torch.no_grad():
        assert float((loaded(x) - model(x)).abs().max()) < TOLERANCE


def test_a_regression_model_exports_its_values_in_the_units_of_the_targets(module, ort, tmp_path):
    """#619: the graph gives each target's value, not the normalized output the network learned."""
    regression = load_worker("regression")
    torch = regression.torch
    build = {
        "model": "resnet18",
        "family": "torchvision",
        "classes": ["age", "size"],
        "params": {"image_size": 64},
    }
    model = regression.build_model(build, False)[0].eval()
    stats = {"target_mean": [40.0, 0.5], "target_std": [12.0, 0.1]}
    save_checkpoint(
        torch, model, tmp_path / "best.pt", image_size=64, mean=[0.5] * 3, std=[0.25] * 3, **stats
    )
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "output": str(tmp_path / "model.torchscript"),
        "format": "torchscript",
        "worker": regression.__name__,
        "task": "regression",
        "build": {**build, "start": "scratch"},
    }
    info = module.export(spec)
    assert info["inputs"] == {"images": ["batch", "3", "64", "64"]} and info["outputs"] == ["values"]
    loaded = torch.jit.load(spec["output"])
    x = torch.rand(2, 3, 64, 64)
    with torch.no_grad():
        expected = model(x) * torch.tensor([12.0, 0.1]) + torch.tensor([40.0, 0.5])
        assert float((loaded(x) - expected).abs().max()) < TOLERANCE
    net, _, axes = module.graph_of(model, "regression", SIZE, stats)
    assert axes == {"images": {0: "batch"}, "values": {0: "batch"}}
    check_exports(
        module, ort, tmp_path, net.inner, "regression", [torch.rand(1, 3, SIZE, SIZE)], torch, stats
    )


# -- Ultralytics ----------------------------------------


def fake_export_weights(checkpoint, fmt, size, opset, output):
    output.write_bytes(b"yolo")
    return {
        "inputs": {"images": ["1", "3", str(size), str(size)]},
        "outputs": ["ultralytics"],
        "opset": opset,
    }


def fake_check_onnx(checkpoint, path, task, image, size, kind="onnx"):
    fake_check_onnx.calls.append((checkpoint, path, task, image, size, path.read_bytes()))
    return {
        f"{kind}_check": {"passed": True, "max_diff": 0.001, "tolerance": 0.01, "output": "scores"},
        f"{kind}_ms": 4.2,
    }


def test_ultralytics_models_are_exported_by_the_yolo_worker(module, tmp_path, monkeypatch):
    worker = SimpleNamespace(export_weights=fake_export_weights, check_onnx=fake_check_onnx)
    monkeypatch.setitem(sys.modules, "fake_yolo_worker", worker)
    fake_check_onnx.calls = []
    cleaned = []
    monkeypatch.setattr(module, "clean_ultralytics_onnx", lambda *args: cleaned.append(args))
    params = {"image_size": 320, "resize": "letterbox"}
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "output": str(tmp_path / "model.onnx"),
        "worker": "fake_yolo_worker",
        "task": "detection",
        "build": {"model": "yolo11n", "family": "ultralytics", "classes": ["a", "b"], "params": params},
    }
    info = module.export(spec)
    ((path, meta, local),) = cleaned
    assert path == tmp_path / "model.part" and str(tmp_path.parent) in local
    assert json.loads(meta["classes"]) == ["a", "b"] and json.loads(meta["output_classes"]) == ["a", "b"]
    assert meta["image_size"] == "320" and meta["task"] == "detection"
    assert (tmp_path / "model.onnx").read_bytes() == b"yolo" and not (tmp_path / "model.part").exists()
    assert info["size"] == 4 and info["image_size"] == 320 and info["resize"] == "letterbox"
    assert info["outputs"] == ["ultralytics"] and info["opset"] == module.OPSET
    # the ONNX file is checked under a hidden name with its own suffix (Ultralytics reads it by its suffix,
    # #1764) and moved to the final name only after the check (#4524)
    ((checkpoint, path, task, image, size, data),) = fake_check_onnx.calls
    assert (checkpoint, path, task, image, size, data) == (
        tmp_path / "best.pt",
        tmp_path / ".checking-model.onnx",
        "detection",
        None,
        320,
        b"yolo",
    )
    assert info["onnx_check"]["passed"] is True and info["onnx_ms"] == 4.2
    tagged = []
    monkeypatch.setattr(module, "clean_ultralytics_torchscript", lambda *args: tagged.append(args))
    scripted = module.export({**spec, "format": "torchscript", "output": str(tmp_path / "model.torchscript")})
    assert len(fake_check_onnx.calls) == 2, "a TorchScript file is checked in place too (#3227)"
    assert scripted["torchscript_check"]["passed"] is True and scripted["torchscript_ms"] == 4.2
    assert "onnx_check" not in scripted
    assert tagged[0][1] == meta, "a TorchScript file gets the same metadata as the ONNX one"
