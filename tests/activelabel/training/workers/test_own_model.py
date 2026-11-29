"""Own models in the training environment (#728): opened safely, then run like the models trained here.

Every model is tiny and built in the test (nothing is downloaded). An Ultralytics checkpoint is imitated with
network classes registered under ``ultralytics.nn.tasks`` (the package itself is not needed); the ONNX tests
need onnx and onnxruntime, the Hugging Face ones transformers.
"""

import json
import os
import sys
import types

import numpy as np
import pytest
from PIL import Image
from tiny_hf import tiny_detr
from worker_loader import WORKERS, load_worker

torch = pytest.importorskip("torch", reason="the own-model worker needs torch (CI job 'training workers')")
try:
    from safetensors.torch import save_file
except ImportError:  # the safetensors test is skipped without it
    save_file = None


@pytest.fixture(scope="module")
def own():
    return load_worker("own_model")


@pytest.fixture(scope="module")
def predict():
    return load_worker("predict")


def image(tmp_path, name="a.png", size=(80, 60)):
    path = tmp_path / name
    Image.new("RGB", size, (120, 30, 200)).save(path)
    return path


def events_of(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]


# -- a stand-in for an Ultralytics network (registered as ultralytics.nn.tasks while a test runs) ---------


class DetectionModel(torch.nn.Module):
    """Answers like a YOLOv8 detector in eval mode: ``((1, 4 + categories, anchors), features)``."""

    def __init__(self, names=None, boxes=None):
        super().__init__()
        self.names = names or {0: "cat", 1: "dog"}
        self.yaml = {}
        self.scale = torch.nn.Parameter(torch.ones(1))
        # one anchor per row: cx, cy, w, h (input pixels) and one score per category
        self.boxes = boxes if boxes is not None else torch.tensor([[32.0, 32.0, 20.0, 20.0, 0.9, 0.1]])

    def forward(self, x, augment=False):
        assert x.shape[1:] == (3, 64, 64)
        out = self.boxes.T.unsqueeze(0) * self.scale
        if augment:  # Ultralytics' test-time augmentation (#325): told apart here by a lower score
            out = out.clone()
            out[:, 4] = 0.8
        return (out, None)


class Evil:
    """Opens a file when unpickled: what a hostile checkpoint does (here harmless, but it must never run)."""

    def __init__(self, marker):
        self.marker = marker

    def __reduce__(self):
        return (open, (str(self.marker), "w"))


@pytest.fixture
def fake_ultralytics(monkeypatch):
    package = types.ModuleType("ultralytics")
    nn = types.ModuleType("ultralytics.nn")
    tasks = types.ModuleType("ultralytics.nn.tasks")
    tasks.DetectionModel = DetectionModel
    monkeypatch.setattr(DetectionModel, "__module__", "ultralytics.nn.tasks")
    for name, module in (("ultralytics", package), ("ultralytics.nn", nn), ("ultralytics.nn.tasks", tasks)):
        monkeypatch.setitem(sys.modules, name, module)
    return tasks


# -- checkpoints -------------------------------------------------------------------------------------------


def test_unwrap_finds_the_weights_and_the_settings(own):
    weights = {"module.fc.weight": torch.zeros(2, 3), "module.fc.bias": torch.zeros(2)}
    assert set(own.unwrap(weights)[0]) == {"fc.weight", "fc.bias"}
    found, meta = own.unwrap({"state_dict": weights, "classes": ["a", "b"], "epoch": 3, "image_size": 64})
    assert set(found) == {"fc.weight", "fc.bias"} and meta == {"classes": ["a", "b"], "image_size": 64}
    assert own.unwrap({"model_state_dict": {"w": torch.ones(1)}})[0] == {"w": torch.ones(1)}
    with pytest.raises(ValueError, match="No weights"):
        own.unwrap({"epoch": 3})


def test_load_weights_never_runs_what_a_pickle_holds(own, tmp_path):
    marker = tmp_path / "ran.txt"
    path = tmp_path / "evil.pt"
    torch.save({"state_dict": {"w": torch.ones(1)}, "x": Evil(marker)}, path)
    with pytest.raises(ValueError, match="more than weights"):
        own.load_weights(path)
    assert not marker.exists()


def test_load_weights_reads_safetensors_and_their_metadata(own, tmp_path):
    if save_file is None or own.load_safetensors is None:
        pytest.skip("safetensors is not installed")
    path = tmp_path / "w.safetensors"
    save_file({"fc.weight": torch.zeros(4, 2)}, str(path), metadata={"model": "resnet18", "other": "x"})
    weights, meta = own.load_weights(path)
    assert list(weights) == ["fc.weight"] and meta == {"model": "resnet18"}


def test_hints_read_the_head_of_the_network(own):
    assert own.outputs_hint({"a.weight": torch.zeros(8, 3, 3, 3), "fc.weight": torch.zeros(5, 8)}) == 5
    detector = {"roi_heads.box_predictor.cls_score.weight": torch.zeros(4, 16), "x.weight": torch.zeros(9, 9)}
    assert own.outputs_hint(detector) == 3
    assert own.outputs_hint({"bias": torch.zeros(2)}) is None
    head = {"roi_heads.keypoint_predictor.kps_score_lowres.weight": torch.zeros(512, 17, 4, 4)}
    assert own.keypoints_hint(head) == 17 and own.keypoints_hint({}) is None


def classifier_own(tmp_path, categories, weights_classes=None, worker=True):
    classification = load_worker("classification")
    build = {
        "model": "mobilenet_v3_small",
        "family": "torchvision",
        "params": {"image_size": 64},
        "start": "scratch",
    }
    net, _ = classification.build_model({**build, "classes": weights_classes or categories}, False)
    path = tmp_path / "weights.pt"
    torch.save({"state_dict": net.state_dict(), "classes": weights_classes or categories}, path)
    spec = {"format": "checkpoint", "path": str(path), "task": "classification", "categories": categories}
    if worker:
        spec.update(worker="classification", build=build)
    return spec


def test_a_checkpoint_without_an_architecture_asks_for_one(own, tmp_path):
    spec = classifier_own(tmp_path, [], ["a", "b", "c"], worker=False)
    opened = own.open_checkpoint({**spec, "task": ""})
    assert opened.needs == ["task_kind", "model"]
    assert opened.found["categories"] == ["a", "b", "c"] and opened.found["outputs"] == 3


def test_a_checkpoint_must_match_its_architecture(own, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(WORKERS))
    spec = classifier_own(tmp_path, ["a", "b"], ["a", "b", "c"])
    with pytest.raises(ValueError, match="do not match mobilenet_v3_small with 2 categories"):
        own.open_checkpoint(spec)


def test_predict_runs_an_own_checkpoint_with_its_mapping(predict, tmp_path, capsys, monkeypatch):
    monkeypatch.syspath_prepend(str(WORKERS))
    own_spec = {**classifier_own(tmp_path, ["a", "b", "c"]), "mapping": {"a": "x", "b": "x", "c": "y"}}
    items = [{"id": "i0", "path": str(image(tmp_path))}]
    spec = {"own": own_spec, "threshold": 0.0, "model": "m4", "items": items, "device": "cpu"}
    assert predict.predict(spec)["images"] == 1
    events = events_of(capsys)
    inspected = next(e for e in events if e["event"] == "inspected")
    assert inspected["needs"] == [] and inspected["found"]["categories"] == ["a", "b", "c"]
    labels = next(e for e in events if e["event"] == "prediction")["labels"]
    assert len(labels) == 1 and labels[0]["label"] in ("x", "y") and labels[0]["model"] == "m4"


def test_predict_stops_after_the_inspection_when_settings_are_missing(predict, tmp_path, capsys):
    own_spec = {**classifier_own(tmp_path, [], ["a", "b"], worker=False), "task": "", "mapping": None}
    spec = {"own": own_spec, "threshold": 0.5, "model": "m1", "items": [], "device": "cpu"}
    assert predict.predict(spec) == {"images": 0, "objects": 0, "unreadable": 0}
    assert [e["event"] for e in events_of(capsys)] == ["inspected"]


# -- Ultralytics -------------------------------------------------------------------------------------------


def test_allowed_globals_are_network_layers_only(own):
    assert own.allowed_global("torch.nn.modules.linear.Linear") is torch.nn.Linear
    for name in ("os.system", "builtins.eval", "torch.nn.functional.relu", "torch.load", "subprocess.Popen"):
        assert own.allowed_global(name) is None


def test_an_ultralytics_checkpoint_is_read_and_run(own, predict, tmp_path, capsys, fake_ultralytics):
    path = tmp_path / "yolo.pt"
    torch.save({"model": DetectionModel(), "train_args": {"imgsz": 64, "task": "detect"}}, path)
    data = own.load_ultralytics(path)
    assert isinstance(data["model"], DetectionModel)
    items = [{"id": "i0", "path": str(image(tmp_path, size=(128, 64)))}]
    own_spec = {
        "format": "ultralytics",
        "path": str(path),
        "task": "",
        "categories": [],
        "mapping": {"cat": "gato"},
    }
    spec = {"own": own_spec, "threshold": 0.5, "model": "m2", "items": items, "device": "cpu"}
    predict.predict(spec)
    events = events_of(capsys)
    found = next(e for e in events if e["event"] == "inspected")["found"]
    assert found == {"task_kind": "detection", "categories": ["cat", "dog"], "input": {"size": 64}}
    (label,) = next(e for e in events if e["event"] == "prediction")["labels"]
    # the box was 20 px wide in the 64 px letterboxed input of a 128 x 64 photo: 40 px of 128
    assert label["label"] == "gato" and label["bbox"][2] == pytest.approx(40 / 128, abs=0.01)


def test_an_ultralytics_detector_uses_its_own_test_time_augmentation(
    own, predict, tmp_path, capsys, fake_ultralytics
):
    """#325: a YOLO detection checkpoint runs with Ultralytics' ``augment=True`` (not flipped here)."""
    path = tmp_path / "yolo.pt"
    torch.save({"model": DetectionModel(), "train_args": {"imgsz": 64, "task": "detect"}}, path)
    items = [{"id": "i0", "path": str(image(tmp_path, size=(64, 64)))}]
    own_spec = {
        "format": "ultralytics",
        "path": str(path),
        "task": "",
        "categories": [],
        "mapping": {"cat": "cat"},
    }
    spec = {"own": own_spec, "threshold": 0.5, "model": "m2", "items": items, "device": "cpu"}
    for tta, score in ((False, 0.9), (True, 0.8)):
        predict.predict({**spec, "options": {"tta": tta}})
        (label,) = next(e for e in events_of(capsys) if e["event"] == "prediction")["labels"]
        assert label["score"] == pytest.approx(score)


def test_only_a_detection_network_without_an_end_to_end_head_has_native_augmentation(own):
    assert own.native_augment(DetectionModel())
    end_to_end = DetectionModel()
    end_to_end.end2end = True
    assert not own.native_augment(end_to_end)
    with_head = DetectionModel()
    with_head.model = torch.nn.Sequential(torch.nn.Identity())
    with_head.model[-1].end2end = True
    assert not own.native_augment(with_head)
    assert not own.native_augment(torch.nn.Linear(1, 1))
    engine = own.YoloEngine(lambda a: a, "detection", 1, 8, 0, 0.5)
    assert not engine.native_tta and not engine.augment


def test_an_ultralytics_checkpoint_that_names_other_code_is_refused(own, tmp_path, fake_ultralytics):
    marker = tmp_path / "ran.txt"
    path = tmp_path / "yolo.pt"
    torch.save({"model": DetectionModel(), "extra": Evil(marker)}, path)
    with pytest.raises(ValueError, match="not allowed"):
        own.load_ultralytics(path)
    assert not marker.exists()


def test_yolo_outputs_are_decoded_in_both_layouts(own):
    columns = np.array([[[10.0, 50.0], [10.0, 50.0], [4.0, 8.0], [4.0, 8.0], [0.9, 0.2], [0.1, 0.3]]])
    boxes, labels, scores, points = own.yolo_decode(columns, 2, 0, 0.25)
    assert boxes == [[8.0, 8.0, 12.0, 12.0], [46.0, 46.0, 54.0, 54.0]] and labels == [1, 2]
    assert scores == pytest.approx([0.9, 0.3]) and points is None
    rows = np.array([[[1.0, 2.0, 3.0, 4.0, 0.8, 1.0, 5.0, 6.0, 1.0], [0, 0, 1, 1, 0.1, 0.0, 0, 0, 0]]])
    boxes, labels, scores, points = own.yolo_decode(rows, 2, 1, 0.5)
    assert boxes == [[1.0, 2.0, 3.0, 4.0]] and labels == [2] and points == [[[5.0, 6.0, 1.0]]]
    with pytest.raises(ValueError, match="not that of a YOLO model"):
        own.yolo_decode(np.zeros((1, 9, 9)), 2, 0, 0.5)


# -- Hugging Face ------------------------------------------------------------------------------------------


@pytest.fixture
def transformers(own):
    if own.transformers is None:
        pytest.skip("transformers is not installed")
    return own.transformers


def test_a_hugging_face_classifier_folder_runs(own, tmp_path, transformers):
    config = transformers.ViTConfig(
        image_size=32, patch_size=8, hidden_size=16, num_hidden_layers=1, num_attention_heads=2,
        intermediate_size=16, id2label={0: "cat", 1: "dog", 2: "bird"},
        label2id={"cat": 0, "dog": 1, "bird": 2},
        architectures=["ViTForImageClassification"],
    )  # fmt: skip
    transformers.ViTForImageClassification(config).save_pretrained(tmp_path / "hf", safe_serialization=True)
    spec = {"format": "hf", "path": str(tmp_path / "hf"), "task": "", "categories": [], "input": {"size": 32}}
    opened = own.open_model(spec, "cpu", 0.1)
    assert opened.found["task_kind"] == "classification" and opened.categories == ["cat", "dog", "bird"]
    ran = opened.engine.run(Image.open(image(tmp_path)).convert("RGB"))
    assert len(ran["probabilities"]) == 3 and sum(ran["probabilities"]) == pytest.approx(1.0)


def test_a_hugging_face_detector_runs_with_its_image_processor(own, tmp_path, transformers):
    hf = types.SimpleNamespace(transformers=transformers)
    model = tiny_detr(hf, labels=2)
    model.config.id2label, model.config.label2id = {0: "car", 1: "bus"}, {"car": 0, "bus": 1}
    model.config.architectures = ["DetrForObjectDetection"]
    model.save_pretrained(tmp_path / "hf", safe_serialization=True)
    transformers.DetrImageProcessor(size={"shortest_edge": 64, "longest_edge": 96}).save_pretrained(
        tmp_path / "hf"
    )
    opened = own.open_model(
        {"format": "hf", "path": str(tmp_path / "hf"), "task": "", "categories": []}, "cpu", 0.0
    )
    assert opened.kind == "detection" and opened.categories == ["car", "bus"]
    with torch.no_grad():
        ran = opened.engine.run(Image.open(image(tmp_path)).convert("RGB"))
    assert len(ran["boxes"]) == len(ran["labels"]) == len(ran["scores"]) > 0
    assert set(ran["labels"]) <= {1, 2}


def test_semantic_maps_leave_what_the_input_did_not_show_empty(own):
    logits = torch.zeros(1, 2, 8, 8)
    logits[:, 1] = 5.0
    out = own.semantic_of(logits, 40, 20, 8, "center_crop")
    assert out["classes_map"].shape == (20, 40)
    assert (out["classes_map"][:, 0] == 0).all() and (out["classes_map"][:, 20] == 2).all()
    assert out["logits"].shape == (1, 2, 20, 40) and out["shown"].shape == (20, 40)
    again = own.semantic_maps(out["logits"], out["shown"])  # what a test-time augmentation recomputes (#325)
    assert (again["classes_map"] == out["classes_map"]).all()


def test_semantic_maps_of_a_model_trained_here_are_the_channels(own):
    logits = torch.zeros(1, 3, 2, 2)
    logits[:, 2, 0] = 4.0
    out = own.semantic_maps(logits)
    assert out["classes_map"].tolist() == [[2, 2], [0, 0]]
    assert out["confidence"][0, 0] > 0.9


# -- ONNX (onnx and onnxruntime) ---------------------------------------------------------------------------


@pytest.fixture
def onnx_tools(own):
    onnx = pytest.importorskip("onnx", reason="the ONNX tests need onnx (CI job 'training workers')")
    pytest.importorskip("onnxruntime", reason="the ONNX tests need onnxruntime (CI job 'training workers')")
    return onnx


def export(module, path, size, onnx, metadata=None):
    torch.onnx.export(
        module, (torch.zeros(1, 3, size, size),), str(path), dynamo=False, input_names=["images"]
    )
    if metadata:
        model = onnx.load(str(path))
        for key, value in metadata.items():
            entry = model.metadata_props.add()
            entry.key, entry.value = key, value
        onnx.save(model, str(path))


def test_an_onnx_classifier_runs(own, tmp_path, onnx_tools):
    net = torch.nn.Sequential(torch.nn.Conv2d(3, 3, 3), torch.nn.AdaptiveAvgPool2d(1), torch.nn.Flatten())
    export(net.eval(), tmp_path / "m.onnx", 32, onnx_tools)
    spec = {"format": "onnx", "path": str(tmp_path / "m.onnx"), "task": "", "categories": ["a", "b", "c"]}
    opened = own.open_model(spec, "cpu", 0.1)
    assert opened.found == {"input": {"size": 32}, "task_kind": "classification", "outputs": 3}
    ran = opened.engine.run(Image.open(image(tmp_path)).convert("RGB"))
    assert sum(ran["probabilities"]) == pytest.approx(1.0)


def test_an_ultralytics_onnx_export_is_read_from_its_metadata(own, tmp_path, onnx_tools):
    net = DetectionModel()
    metadata = {"names": "{0: 'cat', 1: 'dog'}", "task": "detect", "imgsz": "[64, 64]"}
    export(net.eval(), tmp_path / "y.onnx", 64, onnx_tools, metadata)
    opened = own.open_model(
        {"format": "onnx", "path": str(tmp_path / "y.onnx"), "task": "", "categories": []}, "cpu", 0.5
    )
    assert opened.found["categories"] == ["cat", "dog"] and opened.kind == "detection"
    ran = opened.engine.run(Image.open(image(tmp_path, size=(64, 64))).convert("RGB"))
    assert ran["labels"] == [1] and ran["boxes"][0] == pytest.approx([22.0, 22.0, 42.0, 42.0], abs=0.5)


def test_an_onnx_file_with_other_outputs_is_refused(own, tmp_path, onnx_tools):
    net = DetectionModel()  # two outputs once exported, without the Ultralytics metadata
    net.forward = lambda x: (x[:, :1], x[:, :2].mean((2, 3)))
    export(net.eval(), tmp_path / "z.onnx", 64, onnx_tools)
    with pytest.raises(ValueError, match="exported by Ultralytics"):
        own.open_model({"format": "onnx", "path": str(tmp_path / "z.onnx")}, "cpu", 0.5)


def test_an_unknown_format_is_refused(own):
    with pytest.raises(ValueError, match="Unknown model format"):
        own.open_model({"format": "pickle"}, "cpu", 0.5)


def test_the_worker_keeps_ultralytics_offline(own):
    assert os.environ.get("YOLO_AUTOINSTALL") == "false" and os.environ.get("YOLO_OFFLINE") == "true"
