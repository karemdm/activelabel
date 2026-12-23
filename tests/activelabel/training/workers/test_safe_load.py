"""Tests of ``workers/safe_load.py``: checkpoints are opened without running code from them (#1658)."""

import random
import zipfile
from collections import OrderedDict

import numpy as np
import pytest
from worker_loader import load_worker

torch = pytest.importorskip("torch", reason="the training workers need torch (CI job 'training workers')")


@pytest.fixture(scope="module")
def safe_load():
    return load_worker("safe_load")


class Marker:
    """Creates a file when unpickled: what a malicious best.pt does (it must never run)."""

    def __init__(self, path):
        self.path = path

    def __reduce__(self):
        return (open, (str(self.path), "w"))


def test_allowed_globals_are_network_layers_and_plain_values_only(safe_load):
    assert safe_load.allowed_global("torch.nn.modules.linear.Linear") is torch.nn.Linear
    assert safe_load.allowed_global("numpy.ndarray") is np.ndarray
    for name in ("os.system", "builtins.eval", "torch.nn.functional.relu", "torch.load", "subprocess.Popen"):
        assert safe_load.allowed_global(name) is None


def test_a_checkpoint_of_activelabel_opens(safe_load, tmp_path):
    """best.pt and last.pt as the training writes them: weights, settings and the random state."""
    path = tmp_path / "last.pt"
    model = torch.nn.Linear(2, 1)
    resume = {"numpy": np.random.get_state(), "random": random.getstate(), "torch": torch.get_rng_state()}
    torch.save(
        {"state_dict": model.state_dict(), "classes": ["a"], "best": np.float64(0.5), "resume": resume}, path
    )
    data = safe_load.load_checkpoint(path)
    assert isinstance(data["state_dict"], OrderedDict) and data["classes"] == ["a"]
    assert data["resume"]["numpy"][0] == "MT19937"


def test_a_checkpoint_that_runs_code_is_refused_without_running_it(safe_load, tmp_path):
    marker = tmp_path / "ran.txt"
    path = tmp_path / "best.pt"
    torch.save({"state_dict": torch.nn.Linear(2, 1).state_dict(), "note": Marker(marker)}, path)
    with pytest.raises(ValueError, match="not allowed"):
        safe_load.load_checkpoint(path)
    with pytest.raises(ValueError, match="not allowed"):
        safe_load.check_globals(path)
    assert not marker.exists()


def test_a_file_that_is_not_a_checkpoint_is_refused(safe_load, tmp_path):
    path = tmp_path / "best.pt"
    path.write_bytes(b"not weights")
    with pytest.raises(ValueError, match="not valid model weights"):
        safe_load.load_checkpoint(path)


def test_an_ultralytics_checkpoint_needs_a_network(safe_load, tmp_path):
    path = tmp_path / "yolo.pt"
    torch.save({"model": None}, path)
    with pytest.raises(ValueError, match="holds no network"):
        safe_load.load_ultralytics(path)


def test_an_ultralytics_classifier_with_its_image_transforms_opens(safe_load, tmp_path):
    """A YOLO classifier's best.pt keeps the torchvision transforms of its input (model.transforms)."""
    transforms = pytest.importorskip("torchvision.transforms")
    model = torch.nn.Sequential(torch.nn.Linear(2, 1))
    model.transforms = transforms.Compose(
        [
            transforms.Resize(224, interpolation=transforms.InterpolationMode.BILINEAR),
            transforms.CenterCrop(224),
            transforms.ToTensor(),
            transforms.Normalize((0.0, 0.0, 0.0), (1.0, 1.0, 1.0)),
        ]
    )
    path = tmp_path / "best.pt"
    torch.save({"model": model, "ema": None}, path)
    data = safe_load.load_ultralytics(path)
    steps = data["model"].transforms.transforms
    assert [type(step).__name__ for step in steps] == ["Resize", "CenterCrop", "ToTensor", "Normalize"]
    assert steps[0].interpolation is transforms.InterpolationMode.BILINEAR


def test_only_the_classifier_transforms_of_torchvision_are_allowed(safe_load):
    pytest.importorskip("torchvision.transforms")
    for name in (
        "torchvision.transforms.transforms.Lambda",
        "torchvision.io.read_file",
        "torchvision.ops.nms",
    ):
        assert safe_load.allowed_global(name) is None


@pytest.mark.parametrize(
    "name",
    [
        "ultralytics.nn.autobackend.AutoBackend",  # opens other weights and addresses when it is built
        "ultralytics.nn.modules.block.TorchVision",  # loads a torchvision backbone when it is built
        "ultralytics.nn.modules.block.NotALayer",
        "torch.nn.modules.rnn.LSTM",  # a layer, but no catalog model uses it
    ],
)
def test_only_the_listed_network_classes_are_allowed(safe_load, name):
    assert safe_load.allowed_global(name) is None


def test_every_listed_network_class_is_a_module_of_ultralytics_or_torch(safe_load):
    pytest.importorskip("ultralytics", reason="the listed classes are checked where Ultralytics is installed")
    for name in sorted(safe_load.LAYER_CLASSES):
        found = safe_load.allowed_global(name)
        assert isinstance(found, type) and issubclass(found, torch.nn.Module), name


@pytest.mark.parametrize(
    "config",
    [
        "yolo26n.yaml",
        "yolo26n-seg.yaml",
        "yolo26n-pose.yaml",
        "yolo26n-cls.yaml",
        "yolov8n-seg.yaml",
        "yolov8n-pose.yaml",
        "yolo26n-obb.yaml",
        "yolov8n-obb.yaml",
    ],
)
def test_a_catalog_yolo_network_saved_whole_opens(safe_load, tmp_path, config):
    """A network built as Ultralytics builds the catalog models, saved whole as its checkpoints are."""
    tasks = pytest.importorskip("ultralytics.nn.tasks")
    kind = {
        "seg": tasks.SegmentationModel,
        "pose": tasks.PoseModel,
        "cls": tasks.ClassificationModel,
        "obb": tasks.OBBModel,
    }
    model = kind.get(config.split("-")[-1].removesuffix(".yaml"), tasks.DetectionModel)(config, verbose=False)
    path = tmp_path / "best.pt"
    torch.save({"model": model.half(), "ema": None, "train_args": {"imgsz": 64}}, path)
    data = safe_load.load_ultralytics(path)
    assert type(data["model"]) is type(model)


def test_a_checkpoint_that_calls_a_listed_network_class_is_refused_before_building_it(
    safe_load, tmp_path, monkeypatch
):
    """DetectionModel is allowed, but a file that calls DetectionModel("x.yaml") never reaches it (#2133)."""
    tasks = pytest.importorskip("ultralytics.nn.tasks")
    calls = []
    monkeypatch.setattr(tasks.DetectionModel, "__init__", lambda self, *args: calls.append(args))
    path = tmp_path / "best.pt"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(
            "archive/data.pkl",
            b"\x80\x02cultralytics.nn.tasks\nDetectionModel\nX\x06\x00\x00\x00x.yaml\x85R.",
        )
        archive.writestr("archive/version", "3\n")
    for read in (safe_load.check_globals, safe_load.load_checkpoint):
        with pytest.raises(ValueError, match=r"DetectionModel\(\.\.\.\)"):
            read(path)
    assert calls == []
