"""Tests of ``workers/safe_load.py``: checkpoints are opened without running code from them (#1658)."""

import random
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
