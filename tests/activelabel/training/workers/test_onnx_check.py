"""The ONNX check with small torchvision networks built without weights; ONNX Runtime is a fake that runs the
PyTorch module (onnxruntime is not installed where these tests run), with a shift when a test wants a
difference."""

from types import SimpleNamespace

import numpy as np
import pytest

torch = pytest.importorskip("torch")
torchvision = pytest.importorskip("torchvision")

from PIL import Image  # noqa: E402

from activelabel.training.workers import export_onnx, onnx_check  # noqa: E402


class FakeSession:
    """Stands in for ``onnxruntime.InferenceSession``: answers the module's outputs, shifted by ``shift``."""

    def __init__(self, module, shift, input_name):
        self.module, self.shift, self.input_name, self.runs = module, shift, input_name, 0

    def get_inputs(self):
        return [SimpleNamespace(name=self.input_name)]

    def run(self, names, feeds):
        self.runs += 1
        outputs = onnx_check.torch_outputs(self.module, feeds[self.input_name])
        return [o + self.shift if o.dtype.kind == "f" else o for o in outputs]


class FakeRuntime:
    """Stands in for the ``onnxruntime`` module."""

    def __init__(self, module, shift=0.0, input_name="images", drop=False):
        self.module, self.shift, self.input_name, self.drop = module, shift, input_name, drop
        self.sessions = []

    def InferenceSession(self, path, providers):  # noqa: N802 - the name of onnxruntime's class
        assert providers == ["CPUExecutionProvider"]
        session = FakeSession(self.module, self.shift, self.input_name)
        self.sessions.append(session)
        return session


def classifier():
    torch.manual_seed(0)
    return torchvision.models.resnet18(weights=None, num_classes=3).eval()


def detector():
    torch.manual_seed(0)
    inner = torchvision.models.detection.fasterrcnn_mobilenet_v3_large_320_fpn(
        weights=None, weights_backbone=None, num_classes=3, box_score_thresh=0.0
    ).eval()
    return export_onnx.Detections(inner, export_onnx.OUTPUTS["detection"]).eval()


def segmenter():
    torch.manual_seed(0)
    inner = torchvision.models.segmentation.lraspp_mobilenet_v3_large(
        weights=None, weights_backbone=None, num_classes=3
    ).eval()
    return export_onnx.Logits(inner).eval()


def test_a_classifier_that_matches_passes_and_is_timed(tmp_path):
    module = classifier()
    data = onnx_check.model_input("classification", onnx_check.picture(None, 64), [0.5] * 3, [0.25] * 3)
    runtime = FakeRuntime(module)
    result = onnx_check.check(module, tmp_path / "m.onnx", "classification", ["logits"], data, runtime)
    assert result["onnx_check"]["passed"] is True and result["onnx_check"]["max_diff"] == 0.0
    assert result["onnx_check"]["output"] == "logits" and result["onnx_ms"] >= 0
    assert runtime.sessions[0].runs == onnx_check.RUNS + 1


def test_a_difference_above_the_tolerance_fails_and_says_by_how_much(tmp_path):
    module = classifier()
    data = onnx_check.model_input("classification", onnx_check.picture(None, 64), [], [])
    result = onnx_check.check(
        module, tmp_path / "m.onnx", "classification", ["logits"], data, FakeRuntime(module, 0.5)
    )
    found = result["onnx_check"]
    assert found["passed"] is False and found["max_diff"] == pytest.approx(0.5, abs=1e-5)
    assert found["tolerance"] < 0.5


def test_a_segmentation_model_is_compared_on_its_logits(tmp_path):
    module = segmenter()
    data = onnx_check.model_input("semantic", onnx_check.picture(None, 64), [0.5] * 3, [0.25] * 3)
    assert data.shape == (1, 3, 64, 64)
    result = onnx_check.check(
        module, tmp_path / "m.onnx", "semantic", ["logits"], data, FakeRuntime(module, 1e-6)
    )
    assert result["onnx_check"]["passed"] is True


def test_detections_are_matched_by_order(tmp_path):
    module = detector()
    data = onnx_check.model_input("detection", onnx_check.picture(None, 96), [], [])
    assert data.shape == (3, 96, 96)
    names = list(export_onnx.OUTPUTS["detection"])
    runtime = FakeRuntime(module, input_name="image")
    result = onnx_check.check(module, tmp_path / "m.onnx", "detection", names, data, runtime)
    assert result["onnx_check"]["passed"] is True


def test_another_number_of_detections_fails():
    boxes = np.zeros((2, 4), np.float32)
    found = onnx_check.compare(["boxes"], [boxes], [boxes[:1]])
    assert found == {"output": "boxes", "max_diff": None, "tolerance": 0.1, "passed": False}


def test_the_worst_output_is_reported():
    expected = [np.array([1.0, 2.0]), np.array([0.5])]
    found = onnx_check.compare(["boxes", "scores"], expected, [np.array([1.0, 2.05]), np.array([0.501])])
    assert found["output"] == "boxes" and found["passed"] is True
    assert found["max_diff"] == pytest.approx(0.05) and found["tolerance"] == 0.1
    # an empty output next to one that was compared does not hide it
    some = onnx_check.compare(
        ["boxes", "masks"], [np.ones((1, 4)), np.zeros(0)], [np.ones((1, 4)), np.zeros(0)]
    )
    assert some["passed"] is True and some["max_diff"] == 0.0


def test_a_detector_that_finds_nothing_on_both_sides_compared_nothing():
    """#3842: two empty answers are "not checked", never "passed"."""
    names = ["boxes", "labels", "scores"]
    nothing = [np.zeros((0, 4), np.float32), np.zeros(0, np.int64), np.zeros(0, np.float32)]
    found = onnx_check.compare(names, nothing, [n.copy() for n in nothing])
    assert found["passed"] is None and found["empty"] is True and found["max_diff"] is None
    one_side = onnx_check.compare(names, nothing, [np.zeros((1, 4)), np.zeros(1), np.zeros(1)])
    assert one_side["passed"] is False  # one side found something: another number of detections


def test_the_validation_image_is_read_and_a_bad_one_falls_back(tmp_path):
    path = tmp_path / "a.png"
    Image.new("RGB", (30, 20), (255, 0, 0)).save(path)
    pixels = onnx_check.picture(str(path), 16)
    assert pixels.shape == (3, 16, 16) and pixels[0].min() == pytest.approx(1.0) and pixels[1].max() == 0.0
    (tmp_path / "bad.png").write_bytes(b"no")
    assert np.array_equal(onnx_check.picture(str(tmp_path / "bad.png"), 8), onnx_check.picture(None, 8))


def test_without_onnxruntime_the_check_reports_it_and_the_export_stands(tmp_path, monkeypatch):
    monkeypatch.setattr(onnx_check, "onnxruntime", None)
    module = classifier()
    result = onnx_check.verify(module, tmp_path / "m.onnx", "classification", ["logits"], None, 32, {})
    assert result == {
        "onnx_check": {"passed": None, "error": "onnxruntime is not installed in the training environment."}
    }


def test_verify_normalises_with_the_checkpoint(tmp_path, monkeypatch):
    module = classifier()
    seen = []
    monkeypatch.setattr(onnx_check, "safe_check", lambda m, p, t, n, data: seen.append(data) or {})
    onnx_check.verify(
        module,
        tmp_path / "m.onnx",
        "classification",
        ["logits"],
        None,
        8,
        {"mean": [1, 1, 1], "std": [2, 2, 2]},
    )
    raw = onnx_check.picture(None, 8)
    assert np.allclose(seen[0][0], (raw - 1) / 2)


def test_an_onnx_export_carries_the_check(tmp_path, monkeypatch):
    classification = pytest.importorskip("activelabel.training.workers.classification")
    build = {
        "model": "resnet18",
        "family": "torchvision",
        "classes": ["a", "b"],
        "params": {"image_size": 32},
    }
    model = classification.build_model(build, False)[0].eval()
    torch.save({"state_dict": model.state_dict(), "image_size": 32}, tmp_path / "best.pt")
    runtime = FakeRuntime(None)
    monkeypatch.setattr(export_onnx, "write_onnx", lambda module, *args: setattr(runtime, "module", module))
    monkeypatch.setattr(export_onnx, "finish_onnx", lambda path, metadata: path.write_bytes(b"onnx"))
    monkeypatch.setattr(onnx_check, "onnxruntime", runtime)
    image = tmp_path / "val.png"
    Image.new("RGB", (40, 30), (10, 200, 30)).save(image)
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "output": str(tmp_path / "model.onnx"),
        "format": "onnx",
        "worker": classification.__name__,
        "task": "classification",
        "build": {**build, "start": "scratch"},
        "check_image": str(image),
    }
    info = export_onnx.export(spec)
    assert info["onnx_check"]["passed"] is True and info["onnx_ms"] >= 0
    assert (tmp_path / "model.onnx").read_bytes() == b"onnx"


def test_a_torchscript_file_is_loaded_again_and_compared_with_the_module(tmp_path):
    """#3179: the TorchScript export reloads its file, compares one output with PyTorch and times it."""
    module = classifier()
    path = tmp_path / "model.torchscript"
    example = torch.zeros(1, 3, 64, 64)
    export_onnx.write_torchscript(module, example, {"task": "classification"}, path)
    checkpoint = {"mean": [0.5] * 3, "std": [0.25] * 3}
    found = onnx_check.verify_torchscript(module, path, "classification", ["logits"], None, 64, checkpoint)
    assert (
        found["torchscript_check"]["passed"] is True
        and found["torchscript_check"]["task"] == "classification"
    )
    assert found["torchscript_ms"] >= 0 and "onnx_check" not in found


def test_a_torchscript_file_that_differs_from_the_module_fails(tmp_path):
    module = classifier()
    other = torchvision.models.resnet18(weights=None, num_classes=3).eval()  # other weights than the file's
    path = tmp_path / "model.torchscript"
    export_onnx.write_torchscript(other, torch.zeros(1, 3, 64, 64), {}, path)
    found = onnx_check.verify_torchscript(module, path, "classification", ["logits"], None, 64, {})
    assert found["torchscript_check"]["passed"] is False and found["torchscript_check"]["max_diff"] > 0


def test_a_torchscript_file_the_check_cannot_read_keeps_the_export(tmp_path):
    found = onnx_check.verify_torchscript(
        classifier(), tmp_path / "missing.torchscript", "classification", ["logits"], None, 64, {}
    )
    assert found["torchscript_check"]["passed"] is None and found["torchscript_check"]["error"]


def test_a_torchscript_export_carries_the_check(tmp_path):
    classification = pytest.importorskip("activelabel.training.workers.classification")
    build = {
        "model": "resnet18",
        "family": "torchvision",
        "classes": ["a", "b"],
        "params": {"image_size": 32},
    }
    model = classification.build_model(build, False)[0].eval()
    torch.save({"state_dict": model.state_dict(), "image_size": 32}, tmp_path / "best.pt")
    image = tmp_path / "val.png"
    Image.new("RGB", (40, 30), (10, 200, 30)).save(image)
    spec = {
        "checkpoint": str(tmp_path / "best.pt"),
        "output": str(tmp_path / "model.torchscript"),
        "format": "torchscript",
        "worker": classification.__name__,
        "task": "classification",
        "build": {**build, "start": "scratch"},
        "check_image": str(image),
    }
    info = export_onnx.export(spec)
    assert info["torchscript_check"]["passed"] is True and info["torchscript_ms"] >= 0
    assert "onnx_check" not in info and (tmp_path / "model.torchscript").exists()
