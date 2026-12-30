"""Tests of ``workers/own_model.py``."""

import json
import os
import sys
import types

import numpy as np
import pytest
from PIL import Image
from tiny_hf import tiny_detr
from worker_loader import WORKERS, load_worker


@pytest.fixture(scope="module")
def own_model():
    return load_worker("own_model")


run_failures = pytest.importorskip("activelabel.training.workers.run_failures")


torch = pytest.importorskip("torch", reason="the own-model worker needs torch (CI job 'training workers')")
try:
    from safetensors.torch import save_file
except ImportError:  # the safetensors test is skipped without it
    save_file = None


@pytest.fixture(scope="module")
def predict():
    return load_worker("predict")


def image(tmp_path, name="a.png", size=(80, 60)):
    path = tmp_path / name
    Image.new("RGB", size, (120, 30, 200)).save(path)
    return path


def events_of(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]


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
        # the 64 px square, or Ultralytics' minimum rectangle of a letterboxed photo (#2637)
        assert x.shape[1] == 3 and x.shape[3] == 64 and x.shape[2] in (32, 64)
        type(self).last_input = tuple(x.shape)
        out = self.boxes.T.unsqueeze(0) * self.scale + x.mean() * 0  # keeps the input in an exported graph
        if augment:  # Ultralytics' test-time augmentation (#325): told apart here by a lower score
            out = out.clone()
            out[:, 4] = 0.8
        return (out, None)

    def fuse(self, verbose=True):
        """Ultralytics folds the batch normalization into the convolutions before predicting."""
        type(self).fused_quietly = not verbose
        return self


class Evil:
    """Opens a file when unpickled: what a hostile checkpoint does (here harmless, but it must never run)."""

    def __init__(self, marker):
        self.marker = marker

    def __reduce__(self):
        return (open, (str(self.marker), "w"))


class SegmentationModel(torch.nn.Module):
    """Answers like a YOLOv8 segmentation network: ``(predictions, (features, coefficients, protos))``.

    One category, two mask coefficients: the first anchor (a 20 px box at the center of the 64 px input) takes
    the prototype that is inside everywhere, the second one scores too low to be kept.
    """

    def __init__(self):
        super().__init__()
        self.names = {0: "cat"}
        self.yaml = {}
        self.scale = torch.nn.Parameter(torch.ones(1))

    def forward(self, x):
        columns = torch.tensor([[32.0, 32.0, 20.0, 20.0, 0.9, 1.0, 0.0], [8.0, 8.0, 4.0, 4.0, 0.1, 0.0, 1.0]])
        protos = torch.stack([torch.full((16, 16), 10.0), torch.full((16, 16), -10.0)])[None]
        features = [torch.zeros(1, 65, 8, 8)]  # the head's feature maps come first (65 channels: not protos)
        return (columns.T.unsqueeze(0) * self.scale, (features, columns[:, 5:].T[None], protos))


class OBBModel(torch.nn.Module):
    """Answers like a YOLOv8 oriented-box model: ``(1, 4 + categories + 1, anchors)``, the angle last."""

    def __init__(self):
        super().__init__()
        self.names = {0: "ship"}
        self.yaml = {}
        self.scale = torch.nn.Parameter(torch.ones(1))

    def forward(self, x):
        # a 20 x 10 box at the center of the 64 px input, turned a quarter (pi / 2)
        column = torch.tensor([[32.0, 32.0, 20.0, 10.0, 0.9, np.pi / 2]])
        return (column.T.unsqueeze(0) * self.scale, None)


@pytest.fixture
def fake_ultralytics(monkeypatch):
    package = types.ModuleType("ultralytics")
    nn = types.ModuleType("ultralytics.nn")
    tasks = types.ModuleType("ultralytics.nn.tasks")
    tasks.DetectionModel = DetectionModel
    monkeypatch.setattr(DetectionModel, "__module__", "ultralytics.nn.tasks")
    for network in (SegmentationModel, OBBModel):
        setattr(tasks, network.__name__, network)
        monkeypatch.setattr(network, "__module__", "ultralytics.nn.tasks")
    for name, module in (("ultralytics", package), ("ultralytics.nn", nn), ("ultralytics.nn.tasks", tasks)):
        monkeypatch.setitem(sys.modules, name, module)
    return tasks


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


@pytest.fixture
def transformers(own_model):
    if own_model.transformers is None:
        pytest.skip("transformers is not installed")
    return own_model.transformers


@pytest.fixture
def onnx_tools(own_model):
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


def ultralytics_spec(tmp_path, network, task="", mapping=None):
    path = tmp_path / "yolo.pt"
    torch.save({"model": network, "train_args": {"imgsz": 64}}, path)
    return {"format": "ultralytics", "path": str(path), "task": task, "categories": [], "mapping": mapping}


FLOAT, INT = "tensor(float)", "tensor(int64)"


class FakeSession:
    """An onnxruntime session with given inputs, outputs, metadata and answers; remembers its feeds."""

    def __init__(self, inputs, outputs, answers, meta=None):
        self.inputs = [types.SimpleNamespace(name="x", shape=shape, type=FLOAT) for shape in inputs]
        self.outputs = [types.SimpleNamespace(name=n, shape=s, type=t) for n, s, t in outputs]
        self.answers, self.meta, self.feeds = answers, meta or {}, []

    def get_inputs(self):
        return self.inputs

    def get_outputs(self):
        return self.outputs

    def get_modelmeta(self):
        return types.SimpleNamespace(custom_metadata_map=self.meta)

    def run(self, names, feeds):
        self.feeds.append(feeds)
        return self.answers


@pytest.fixture
def fake_onnxruntime(own_model, monkeypatch):
    sessions = []
    runtime = types.SimpleNamespace(
        get_available_providers=lambda: ["CPUExecutionProvider"],
        InferenceSession=lambda path, providers: sessions[-1],
    )
    monkeypatch.setattr(own_model, "onnxruntime", runtime)
    return sessions


def test_unwrap_finds_the_weights_and_the_settings(own_model):
    weights = {"module.fc.weight": torch.zeros(2, 3), "module.fc.bias": torch.zeros(2)}
    assert set(own_model.unwrap(weights)[0]) == {"fc.weight", "fc.bias"}
    found, meta = own_model.unwrap(
        {"state_dict": weights, "classes": ["a", "b"], "epoch": 3, "image_size": 64}
    )
    assert set(found) == {"fc.weight", "fc.bias"} and meta == {"classes": ["a", "b"], "image_size": 64}
    assert own_model.unwrap({"model_state_dict": {"w": torch.ones(1)}})[0] == {"w": torch.ones(1)}
    with pytest.raises(ValueError, match="No weights"):
        own_model.unwrap({"epoch": 3})


def test_load_weights_never_runs_what_a_pickle_holds(own_model, tmp_path):
    marker = tmp_path / "ran.txt"
    path = tmp_path / "evil.pt"
    torch.save({"state_dict": {"w": torch.ones(1)}, "x": Evil(marker)}, path)
    with pytest.raises(ValueError, match="more than weights"):
        own_model.load_weights(path)
    assert not marker.exists()


def test_load_weights_reads_safetensors_and_their_metadata(own_model, tmp_path):
    if save_file is None or own_model.load_safetensors is None:
        pytest.skip("safetensors is not installed")
    path = tmp_path / "w.safetensors"
    save_file({"fc.weight": torch.zeros(4, 2)}, str(path), metadata={"model": "resnet18", "other": "x"})
    weights, meta = own_model.load_weights(path)
    assert list(weights) == ["fc.weight"] and meta == {"model": "resnet18"}


def test_hints_read_the_head_of_the_network(own_model):
    assert own_model.outputs_hint({"a.weight": torch.zeros(8, 3, 3, 3), "fc.weight": torch.zeros(5, 8)}) == 5
    detector = {"roi_heads.box_predictor.cls_score.weight": torch.zeros(4, 16), "x.weight": torch.zeros(9, 9)}
    assert own_model.outputs_hint(detector) == 3
    assert own_model.outputs_hint({"bias": torch.zeros(2)}) is None
    head = {"roi_heads.keypoint_predictor.kps_score_lowres.weight": torch.zeros(512, 17, 4, 4)}
    assert own_model.keypoints_hint(head) == 17 and own_model.keypoints_hint({}) is None


def test_a_checkpoint_without_an_architecture_asks_for_one(own_model, tmp_path):
    spec = classifier_own(tmp_path, [], ["a", "b", "c"], worker=False)
    opened = own_model.open_checkpoint({**spec, "task": ""})
    assert opened.needs == ["task_kind", "model"]
    assert opened.found["categories"] == ["a", "b", "c"] and opened.found["outputs"] == 3


def test_a_checkpoint_must_match_its_architecture(own_model, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(WORKERS))
    spec = classifier_own(tmp_path, ["a", "b"], ["a", "b", "c"])
    with pytest.raises(ValueError, match="do not match mobilenet_v3_small with 2 categories"):
        own_model.open_checkpoint(spec)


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


def test_an_ultralytics_checkpoint_is_read_and_run(own_model, predict, tmp_path, capsys, fake_ultralytics):
    path = tmp_path / "yolo.pt"
    torch.save({"model": DetectionModel(), "train_args": {"imgsz": 64, "task": "detect"}}, path)
    data = own_model.load_ultralytics(path)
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
    # read as Ultralytics' predict does: a 64 x 32 input, without the gray bands above and below
    assert DetectionModel.last_input == (1, 3, 32, 64)


def test_an_ultralytics_network_is_fused_before_it_predicts(own_model, tmp_path, fake_ultralytics):
    """Fused as Ultralytics' predict does: the unfused network was about a third slower on the CPU."""
    path = tmp_path / "yolo.pt"
    torch.save({"model": DetectionModel(), "train_args": {"imgsz": 64, "task": "detect"}}, path)
    own_spec = {"format": "ultralytics", "path": str(path), "task": "", "categories": []}
    DetectionModel.fused_quietly = False
    assert own_model.open_ultralytics(own_spec, "cpu", 0.5).engine is not None
    assert DetectionModel.fused_quietly  # no summary line on the worker's output
    assert own_model.fused(torch.nn.Identity()).__class__ is torch.nn.Identity  # nothing to fuse: kept


def test_an_ultralytics_detector_uses_its_own_test_time_augmentation(
    own_model, predict, tmp_path, capsys, fake_ultralytics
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


def test_an_ultralytics_checkpoint_that_names_other_code_is_refused(own_model, tmp_path, fake_ultralytics):
    marker = tmp_path / "ran.txt"
    path = tmp_path / "yolo.pt"
    torch.save({"model": DetectionModel(), "extra": Evil(marker)}, path)
    with pytest.raises(ValueError, match="not allowed"):
        own_model.load_ultralytics(path)
    assert not marker.exists()


def test_a_hugging_face_classifier_folder_runs(own_model, tmp_path, transformers):
    config = transformers.ViTConfig(
        image_size=32, patch_size=8, hidden_size=16, num_hidden_layers=1, num_attention_heads=2,
        intermediate_size=16, id2label={0: "cat", 1: "dog", 2: "bird"},
        label2id={"cat": 0, "dog": 1, "bird": 2},
        architectures=["ViTForImageClassification"],
    )  # fmt: skip
    transformers.ViTForImageClassification(config).save_pretrained(tmp_path / "hf", safe_serialization=True)
    spec = {"format": "hf", "path": str(tmp_path / "hf"), "task": "", "categories": [], "input": {"size": 32}}
    opened = own_model.open_model(spec, "cpu", 0.1)
    assert opened.found["task_kind"] == "classification" and opened.categories == ["cat", "dog", "bird"]
    ran = opened.engine.run(Image.open(image(tmp_path)).convert("RGB"))
    assert len(ran["probabilities"]) == 3 and sum(ran["probabilities"]) == pytest.approx(1.0)


def test_a_hugging_face_detector_runs_with_its_image_processor(own_model, tmp_path, transformers):
    hf = types.SimpleNamespace(transformers=transformers)
    model = tiny_detr(hf, labels=2)
    model.config.id2label, model.config.label2id = {0: "car", 1: "bus"}, {"car": 0, "bus": 1}
    model.config.architectures = ["DetrForObjectDetection"]
    model.save_pretrained(tmp_path / "hf", safe_serialization=True)
    transformers.DetrImageProcessor(size={"shortest_edge": 64, "longest_edge": 96}).save_pretrained(
        tmp_path / "hf"
    )
    opened = own_model.open_model(
        {"format": "hf", "path": str(tmp_path / "hf"), "task": "", "categories": []}, "cpu", 0.0
    )
    assert opened.kind == "detection" and opened.categories == ["car", "bus"]
    with torch.no_grad():
        ran = opened.engine.run(Image.open(image(tmp_path)).convert("RGB"))
    assert len(ran["boxes"]) == len(ran["labels"]) == len(ran["scores"]) > 0
    assert set(ran["labels"]) <= {1, 2}


def test_an_onnx_classifier_runs(own_model, tmp_path, onnx_tools):
    net = torch.nn.Sequential(torch.nn.Conv2d(3, 3, 3), torch.nn.AdaptiveAvgPool2d(1), torch.nn.Flatten())
    export(net.eval(), tmp_path / "m.onnx", 32, onnx_tools)
    spec = {"format": "onnx", "path": str(tmp_path / "m.onnx"), "task": "", "categories": ["a", "b", "c"]}
    opened = own_model.open_model(spec, "cpu", 0.1)
    assert opened.found == {"input": {"size": 32}, "task_kind": "classification", "outputs": 3}
    ran = opened.engine.run(Image.open(image(tmp_path)).convert("RGB"))
    assert sum(ran["probabilities"]) == pytest.approx(1.0)


def test_an_onnx_asked_for_a_gpu_says_when_it_runs_on_the_cpu(own_model, tmp_path, onnx_tools, monkeypatch):
    net = torch.nn.Sequential(torch.nn.Conv2d(3, 3, 3), torch.nn.AdaptiveAvgPool2d(1), torch.nn.Flatten())
    export(net.eval(), tmp_path / "m.onnx", 32, onnx_tools)
    spec = {"format": "onnx", "path": str(tmp_path / "m.onnx"), "task": "", "categories": ["a", "b", "c"]}
    monkeypatch.setattr(own_model.onnxruntime, "get_available_providers", lambda: ["CPUExecutionProvider"])
    assert own_model.open_model(spec, "cuda:0", 0.1).found["device_used"] == "cpu"
    assert "device_used" not in own_model.open_model(spec, "cpu", 0.1).found


def test_an_ultralytics_onnx_export_is_read_from_its_metadata(own_model, tmp_path, onnx_tools):
    net = DetectionModel()
    metadata = {"names": "{0: 'cat', 1: 'dog'}", "task": "detect", "imgsz": "[64, 64]"}
    export(net.eval(), tmp_path / "y.onnx", 64, onnx_tools, metadata)
    opened = own_model.open_model(
        {"format": "onnx", "path": str(tmp_path / "y.onnx"), "task": "", "categories": []}, "cpu", 0.5
    )
    assert opened.found["categories"] == ["cat", "dog"] and opened.kind == "detection"
    ran = opened.engine.run(Image.open(image(tmp_path, size=(64, 64))).convert("RGB"))
    assert ran["labels"] == [1] and ran["boxes"][0] == pytest.approx([22.0, 22.0, 42.0, 42.0], abs=0.5)


def test_a_yolo_onnx_exported_here_is_fitted_by_its_recorded_resize(own_model, tmp_path, onnx_tools):
    metadata = {"names": "{0: 'cat', 1: 'dog'}", "task": "detect", "imgsz": "[64, 64]", "resize": "stretch"}
    export(DetectionModel().eval(), tmp_path / "y.onnx", 64, onnx_tools, metadata)
    spec = {"format": "onnx", "path": str(tmp_path / "y.onnx"), "task": "", "categories": []}
    ran = own_model.open_model(spec, "cpu", 0.5).engine.run(
        Image.open(image(tmp_path, size=(128, 64))).convert("RGB")
    )
    # stretched back: x doubles, y stays (a letterbox would give y 12..52)
    assert ran["boxes"][0] == pytest.approx([44.0, 22.0, 84.0, 42.0], abs=1.0)


def test_an_onnx_file_without_an_input_is_refused(own_model, tmp_path, onnx_tools):
    helper = onnx_tools.helper
    constant = helper.make_node(
        "Constant", [], ["out"], value=helper.make_tensor("v", onnx_tools.TensorProto.FLOAT, [1], [1.0])
    )
    output = helper.make_tensor_value_info("out", onnx_tools.TensorProto.FLOAT, [1])
    graph = helper.make_graph([constant], "no_input", [], [output])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)])
    model.ir_version = 8
    onnx_tools.save(model, str(tmp_path / "n.onnx"))
    with pytest.raises(run_failures.CodedFailure) as refused:
        own_model.open_model({"format": "onnx", "path": str(tmp_path / "n.onnx")}, "cpu", 0.5)
    assert refused.value.code == "own_model_onnx_no_input"


def test_an_onnx_file_with_other_outputs_is_refused(own_model, tmp_path, onnx_tools):
    net = DetectionModel()  # two outputs once exported, without the Ultralytics metadata
    net.forward = lambda x: (x[:, :1], x[:, :2].mean((2, 3)))
    export(net.eval(), tmp_path / "z.onnx", 64, onnx_tools)
    with pytest.raises(ValueError, match="ONNX layouts"):
        own_model.open_model({"format": "onnx", "path": str(tmp_path / "z.onnx")}, "cpu", 0.5)


def test_an_unknown_format_is_refused(own_model):
    with pytest.raises(ValueError, match="Unknown model format"):
        own_model.open_model({"format": "pickle"}, "cpu", 0.5)


def test_the_worker_keeps_ultralytics_offline(own_model):
    assert os.environ.get("YOLO_AUTOINSTALL") == "false" and os.environ.get("YOLO_OFFLINE") == "true"


def test_an_ultralytics_segmentation_checkpoint_gives_masks(
    own_model, predict, tmp_path, capsys, fake_ultralytics
):
    own_spec = ultralytics_spec(tmp_path, SegmentationModel(), mapping={"cat": "gato"})
    items = [{"id": "i0", "path": str(image(tmp_path, size=(64, 64)))}]
    predict.predict({"own": own_spec, "threshold": 0.5, "model": "m3", "items": items, "device": "cpu"})
    events = events_of(capsys)
    assert next(e for e in events if e["event"] == "inspected")["found"]["task_kind"] == "instance"
    (label,) = next(e for e in events if e["event"] == "prediction")["labels"]
    assert label["label"] == "gato" and label["bbox"] == pytest.approx([22 / 64, 22 / 64, 20 / 64, 20 / 64])
    # the prototype is inside everywhere: the mask is the 20 x 20 px box it is cut to
    assert label["mask"]["size"] == [64, 64] and sum(label["mask"]["counts"][1::2]) == 400


def test_an_ultralytics_obb_checkpoint_gives_four_point_polygons(
    own_model, predict, tmp_path, capsys, fake_ultralytics
):
    own_spec = ultralytics_spec(tmp_path, OBBModel(), mapping={"ship": "boat"})
    items = [{"id": "i0", "path": str(image(tmp_path, size=(64, 64)))}]
    spec = {"own": own_spec, "threshold": 0.5, "model": "m3", "items": items, "device": "cpu"}
    predict.predict({**spec, "options": {"tta": True}})  # an oriented box is never mirrored
    (label,) = next(e for e in events_of(capsys) if e["event"] == "prediction")["labels"]
    (ring,) = label["polygons"]  # turned a quarter: the 20 px side is upright
    assert np.allclose(np.array(ring) * 64, [[37, 22], [37, 42], [27, 42], [27, 22]], atol=1e-3)
    assert label["bbox"] == pytest.approx([27 / 64, 22 / 64, 10 / 64, 20 / 64]) and label["label"] == "boat"


def test_an_obb_checkpoint_set_to_another_kind_is_refused_with_a_code(
    own_model, predict, tmp_path, capsys, fake_ultralytics
):
    with pytest.raises(run_failures.CodedFailure) as refused:
        own_model.open_model(ultralytics_spec(tmp_path, OBBModel(), task="detection"), "cpu", 0.5)
    assert refused.value.code == "own_model_obb_project"
    own_spec = ultralytics_spec(tmp_path, OBBModel(), task="detection")
    spec = {"own": own_spec, "threshold": 0.5, "model": "m1", "items": [], "device": "cpu"}
    (tmp_path / "spec.json").write_text(json.dumps(spec))
    assert predict.main(["predict.py", str(tmp_path / "spec.json")]) == 1
    error = next(e for e in events_of(capsys) if e["event"] == "error")
    assert error["code"] == "own_model_obb_project" and "oriented boxes" in error["message"]


def test_a_yolo_network_runs_as_its_own_kind_only(own_model, tmp_path, fake_ultralytics):
    with pytest.raises(ValueError, match="makes instance labels, not detection"):
        own_model.open_model(ultralytics_spec(tmp_path, SegmentationModel(), task="detection"), "cpu", 0.5)
    assert own_model.yolo_kind({"task": ""}, "obb") == "obb"


def test_a_raw_yolo_segmentation_onnx_is_read_by_its_shapes(own_model, tmp_path, fake_onnxruntime):
    predictions, (_, _, protos) = SegmentationModel()(torch.zeros(1, 3, 64, 64))
    fake_onnxruntime.append(
        FakeSession(
            [[1, 3, 64, 64]],
            [("output0", [1, 7, 2], FLOAT), ("output1", [1, 2, 16, 16], FLOAT)],
            [predictions.detach().numpy(), protos.numpy()],
        )
    )
    spec = {"format": "onnx", "path": "m.onnx", "task": "", "categories": []}
    opened = own_model.open_model(spec, "cpu", 0.5)
    assert opened.found == {"task_kind": "instance", "input": {"size": 64}}  # 2 anchors: not counted
    assert opened.needs == ["categories"]
    engine = own_model.open_model({**spec, "categories": ["cat"]}, "cpu", 0.5).engine
    ran = engine.run(Image.open(image(tmp_path, size=(64, 64))).convert("RGB"))
    assert ran["labels"] == [1] and ran["boxes"][0] == pytest.approx([22, 22, 42, 42], abs=0.01)
    assert int(ran["masks"][0].sum()) == 400


def test_an_ultralytics_onnx_of_dynamic_size_reads_the_minimum_rectangle(
    own_model, tmp_path, fake_onnxruntime
):
    """As Ultralytics' predict reads it: a 128 x 64 photo gives a 64 x 32 input, not the 64 px square."""
    # a 20 px box at the center of the 64 x 32 input
    box = torch.tensor([[32.0, 16.0, 20.0, 20.0, 0.9, 0.1]])
    predictions = DetectionModel(boxes=box)(torch.zeros(1, 3, 64, 64))[0].detach().numpy()
    meta = {"names": "{0: 'cat', 1: 'dog'}", "task": "detect", "imgsz": "[64, 64]", "stride": "32"}
    session = FakeSession(
        [["batch", 3, "height", "width"]], [("output0", ["batch", 6, "anchors"], FLOAT)], [predictions], meta
    )
    fake_onnxruntime.append(session)
    spec = {"format": "onnx", "path": "m.onnx", "task": "", "categories": []}
    ran = own_model.open_model(spec, "cpu", 0.5).engine.run(
        Image.open(image(tmp_path, size=(128, 64))).convert("RGB")
    )
    assert session.feeds[0]["x"].shape == (1, 3, 32, 64)
    # 20 px of the input are 40 px of the photo, the box in its middle
    assert ran["boxes"][0] == pytest.approx([44, 12, 84, 52], abs=0.5)
    assert own_model.rectangle_stride([1, 3, 64, 64], meta) == 0  # a fixed size: the whole square
    assert own_model.rectangle_stride(["b", 3, "h", "w"], {}) == 0  # not an Ultralytics export
    assert own_model.rectangle_stride(["b", 3, "h", "w"], {"names": "{}"}) == 32


def test_a_raw_yolo_onnx_may_be_run_as_oriented_boxes(own_model, tmp_path, fake_onnxruntime):
    predictions = OBBModel()(torch.zeros(1, 3, 64, 64))[0].detach().numpy()
    fake_onnxruntime.append(FakeSession([[1, 3, 64, 64]], [("y", [1, 6, 1], FLOAT)], [predictions]))
    spec = {"format": "onnx", "path": "m.onnx", "task": "", "categories": ["ship"]}
    assert own_model.open_model(spec, "cpu", 0.5).kind == "detection"  # the shape alone tells boxes
    engine = own_model.open_model({**spec, "task": "obb"}, "cpu", 0.5).engine
    ran = engine.run(Image.open(image(tmp_path, size=(64, 64))).convert("RGB"))
    assert np.allclose(ran["polygons"], [[[37, 22], [37, 42], [27, 42], [27, 22]]], atol=1e-3)


def test_a_torchvision_style_onnx_detector_with_masks(own_model, tmp_path, fake_onnxruntime):
    masks = np.zeros((2, 1, 32, 32), dtype="float32")
    masks[0, 0, :16] = 0.9  # the top half of the input
    session = FakeSession(
        [[3, 32, 32]],
        [
            ("boxes", [None, 4], FLOAT),
            ("labels", [None], INT),
            ("scores", [None], FLOAT),
            ("masks", [None, 1, 32, 32], FLOAT),
        ],
        [np.array([[0.0, 0.0, 32.0, 16.0], [1, 1, 2, 2]]), np.array([2, 1]), np.array([0.9, 0.2]), masks],
        {"resize": "stretch", "image_size": "32", "mean": "[]", "std": "[]", "task": "instance"},
    )
    fake_onnxruntime.append(session)
    spec = {"format": "onnx", "path": "m.onnx", "task": "", "categories": ["a", "b"], "input": {"size": 64}}
    opened = own_model.open_model(spec, "cpu", 0.5)
    expected = {"size": 32, "mean": [0.0, 0.0, 0.0], "std": [1.0, 1.0, 1.0], "resize": "stretch"}
    assert opened.kind == "instance" and opened.found["input"] == expected
    ran = opened.engine.run(Image.open(image(tmp_path, size=(64, 32))).convert("RGB"))
    assert session.feeds[0]["x"].shape == (3, 32, 32)  # one image, no batch axis, the file's own side
    assert ran["labels"] == [2] and ran["boxes"] == [pytest.approx([0, 0, 64, 16])]
    assert ran["masks"][0].shape == (32, 64) and ran["masks"][0][:16].all() and not ran["masks"][0][16:].any()
