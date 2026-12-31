import importlib.util
import json
import sys
from functools import partial
from pathlib import Path

import pytest
from PIL import Image
from segmentation_cases import CLASSES, SQUARE, FakeSmp

WORKER = Path(__file__).parents[4] / "src" / "activelabel" / "training" / "workers" / "segmentation.py"


@pytest.fixture(scope="module")
def worker():
    pytest.importorskip("torch", reason="the training workers import torch, absent from the app environment")
    spec = importlib.util.spec_from_file_location("segmentation_worker", WORKER)
    module = importlib.util.module_from_spec(spec)
    sys.modules["segmentation_worker"] = module
    spec.loader.exec_module(module)
    return module


def _load_changed_spec(worker, path, spec, **changes):
    """Write ``spec`` with ``changes`` to ``path`` and load it with the worker."""
    path.write_text(json.dumps({**spec, **changes}))
    return worker.load_spec(path)


def test_load_spec(worker, tmp_path):
    spec = {
        "task": "semantic",
        "model": "fcn_resnet50",
        "family": "torchvision",
        "start": "transfer",
        "params": {},
        "classes": CLASSES,
        "parts": {"train": [{"path": "a"}, {"path": "b"}], "val": [{"path": "c"}]},
        "output_dir": str(tmp_path),
        "metric": "miou",
    }
    path = tmp_path / "spec.json"

    check = partial(_load_changed_spec, worker, path, spec)

    assert check()["model"] == "fcn_resnet50"
    for bad in (
        {"task": "classification"},
        {"model": "resnet18"},
        {"start": "x"},
        {"metric": "accuracy"},
        {"fold": "all"},
        {"parts": {"train": [{"path": "a"}, {"path": "b"}], "val": []}},
        {"parts": {"train": [{"path": "a"}], "val": [{"path": "c"}]}},
    ):
        with pytest.raises(worker.SpecError):
            check(**bad)


def test_tiny_model_and_its_loss(worker):
    torch = pytest.importorskip("torch")
    pytest.importorskip("torchvision")
    image = torch.rand(3, 16, 16)
    mask = torch.zeros(16, 16, dtype=torch.long)
    mask[:8, :8] = 2
    params = {"lr": 0.01, "weight_decay": 0.0, "optimizer": "sgd", "backbone_lr_factor": 0.1}
    spec = {"model": "lraspp_mobilenet_v3_large", "classes": CLASSES, "start": "scratch", "params": params}
    model = worker.build_model(spec, pretrained=False)
    out = model(image[None].repeat(2, 1, 1, 1))
    assert out["out"].shape == (2, 3, 16, 16)
    loss = worker.segmentation_loss(out, mask[None].repeat(2, 1, 1), torch.nn.CrossEntropyLoss())
    assert float(loss) > 0
    assert worker.make_optimizer(spec, model, torch) is not None
    assert worker.options.pick_device(torch) in ("cuda", "mps", "cpu")


def test_training_with_weights_and_dice_loss(worker, tmp_path, monkeypatch):
    pytest.importorskip("torchvision")
    Image.new("RGB", (32, 32), (200, 10, 10)).save(tmp_path / "a.png")
    obj = {"label": 0, "polygons": [SQUARE]}
    items = [{"path": str(tmp_path / "a.png"), "objects": [obj]} for _ in range(4)]
    params = {
        "epochs": 1,
        "batch_size": 2,
        "lr": 0.001,
        "optimizer": "adamw",
        "weight_decay": 0.0,
        "scheduler": "none",
        "warmup_epochs": 0,
        "image_size": 32,
        "resize": "stretch",
        "augmentation": "none",
        "patience": 0,
        "seed": 1,
        "start": "scratch",
        "backbone_lr_factor": 0.1,
        "amp": "auto",
        "class_weights": "inverse",
        "loss": "cross_entropy_dice",
    }
    seen = []
    monkeypatch.setattr(worker, "emit", lambda event, **fields: seen.append((event, fields)))
    results = worker.train(
        {
            "task": "semantic",
            "model": "lraspp_mobilenet_v3_large",
            "family": "torchvision",
            "classes": CLASSES,
            "start": "scratch",
            "params": params,
            "seed": 1,
            "metric": "miou",
            "fold": None,
            "parts": {"train": items, "val": items[:2]},
            "output_dir": str(tmp_path / "out"),
            "device": "cpu",
            "augmentations": [],
            "digest": "d",
        }
    )
    assert results["epochs_run"] == 1
    assert any(e == "log" and "Class weights" in f["message"] for e, f in seen)


def smp_spec(tmp_path, image_size=32, start="transfer"):
    Image.new("RGB", (32, 32), (200, 10, 10)).save(tmp_path / "a.png")
    items = [
        {"path": str(tmp_path / "a.png"), "objects": [{"label": 0, "polygons": [SQUARE]}]} for _ in range(4)
    ]
    params = {
        "epochs": 1,
        "batch_size": 2,
        "lr": 0.001,
        "optimizer": "adamw",
        "weight_decay": 0.0,
        "scheduler": "none",
        "warmup_epochs": 0,
        "image_size": image_size,
        "resize": "stretch",
        "augmentation": "none",
        "patience": 0,
        "seed": 1,
        "start": start,
        "backbone_lr_factor": 0.1,
        "amp": "auto",
        "class_weights": "none",
        "loss": "cross_entropy",
    }
    return {
        "task": "semantic",
        "model": "Unet:resnet34",
        "family": "smp",
        "classes": CLASSES,
        "start": start,
        "params": params,
        "seed": 1,
        "metric": "miou",
        "fold": None,
        "parts": {"train": items, "val": items[:2]},
        "output_dir": str(tmp_path / "out"),
        "device": "cpu",
        "augmentations": [],
        "digest": "d",
    }


def test_smp_needs_sides_that_are_a_multiple_of_32(worker, tmp_path):
    file = tmp_path / "spec.json"
    file.write_text(json.dumps(smp_spec(tmp_path, image_size=100)))
    with pytest.raises(worker.SpecError, match="multiple of 32"):
        worker.load_spec(file)
    file.write_text(json.dumps({**smp_spec(tmp_path), "model": "Unet"}))
    with pytest.raises(worker.SpecError, match="Unknown segmentation_models_pytorch"):
        worker.load_spec(file)


def test_an_smp_model_trains_with_the_segmentation_worker(worker, tmp_path, monkeypatch):
    """A short real training (CPU) of an smp-shaped network: transfer trains the decoder and head only."""
    networks = importlib.import_module("activelabel.training.workers.segmentation_model")
    monkeypatch.setattr(networks, "smp", FakeSmp(worker.torch))  # the module the worker builds with
    monkeypatch.setattr(worker, "emit", lambda event, **fields: None)
    results = worker.train(smp_spec(tmp_path))
    assert results["epochs_run"] == 1 and "miou" in results["val"]
    # the images of the validation part give its n and the interval of each mean (#4235)
    assert results["val"]["images"] == len(smp_spec(tmp_path)["parts"]["val"])
    assert set(results["val"]["cis"]) <= {"miou", "dice", "pixel_accuracy"}
    assert (tmp_path / "out" / "best.pt").exists()


@pytest.mark.parametrize(("lower", "best"), [(True, 2), (False, 1)])
def test_the_best_epoch_follows_the_direction_of_the_metric(worker, tmp_path, monkeypatch, lower, best):
    """#619: an error metric (lower is better) picks the epoch with the smallest value."""
    pytest.importorskip("torchvision")
    Image.new("RGB", (32, 32), (200, 10, 10)).save(tmp_path / "a.png")
    items = [
        {"path": str(tmp_path / "a.png"), "objects": [{"label": 0, "polygons": [SQUARE]}]} for _ in range(2)
    ]
    values = iter([0.5, 0.2, 0.4])
    real = worker.evaluation
    monkeypatch.setattr(
        worker, "evaluation", lambda matrix, classes: {**real(matrix, classes), "miou": next(values)}
    )
    monkeypatch.setattr(worker, "emit", lambda event, **fields: None)
    params = {
        "epochs": 3, "batch_size": 2, "lr": 0.001, "optimizer": "adamw", "weight_decay": 0.0,
        "scheduler": "plateau", "warmup_epochs": 0, "image_size": 32, "resize": "stretch",
        "augmentation": "none", "patience": 0, "seed": 1, "start": "scratch", "backbone_lr_factor": 0.1,
        "amp": "auto",
    }  # fmt: skip
    spec = {
        "task": "semantic", "model": "lraspp_mobilenet_v3_large", "family": "torchvision", "classes": CLASSES,
        "start": "scratch", "params": params, "seed": 1, "metric": "miou", "fold": None,
        "parts": {"train": items, "val": items}, "output_dir": str(tmp_path / "out"), "device": "cpu",
        "augmentations": [], "digest": "d", "lower_is_better": lower,
    }  # fmt: skip
    assert worker.train(spec)["best_epoch"] == best


def test_the_test_part_keeps_each_image_matrix_and_the_interval_of_the_metric(worker, tmp_path):
    torch = worker.torch
    masks = torch.tensor([[[0, 1], [1, 1]], [[0, 0], [1, 0]]])
    logits = torch.nn.functional.one_hot(torch.tensor([[[0, 1], [0, 1]], [[0, 0], [1, 0]]]), 2).permute(
        0, 3, 1, 2
    )
    images = []
    loss, matrix = worker.run_epoch(
        lambda x: {"out": logits.float()},
        [(torch.zeros(2, 3, 2, 2), masks)],
        "cpu",
        torch,
        lambda out, target: torch.tensor(0.0),
        2,
        per_image=images,
    )
    assert images == [[[1, 0], [1, 2]], [[3, 0], [0, 1]]] and matrix == [[4, 0], [1, 3]]
    test = {}
    worker.add_test_ci(tmp_path, test, images * 5, "miou")
    assert test["ci"]["metric"] == "miou" and test["ci"]["high"] <= 1.0
    assert json.loads((tmp_path / "test_images.json").read_text(encoding="utf-8"))["task"] == "semantic"


def test_pixels_outside_the_photo_count_in_no_metric(worker):
    """#2847, by hand: a 5x4 input whose rows 0 and 3 are letterbox bands (255) and rows 1-2 the photo, all of
    class 1; the model finds 8 of those 10 pixels and answers background on the bands. Counting the bands as
    background gave (10 + 8) / 20 = 90 % pixel accuracy; on the photo alone it is 8 / 10 = 80 %."""
    torch = worker.torch
    masks = torch.full((1, 4, 5), worker.IGNORE)
    masks[0, 1:3] = 1
    predicted = torch.zeros(1, 4, 5, dtype=torch.long)
    predicted[0, 1:3] = 1
    predicted[0, 2, :2] = 0  # 2 misses
    logits = torch.nn.functional.one_hot(predicted, 2).permute(0, 3, 1, 2).float()
    images = []
    _, matrix = worker.run_epoch(
        lambda x: {"out": logits},
        [(torch.zeros(1, 3, 4, 5), masks)],
        "cpu",
        torch,
        lambda out, target: torch.tensor(0.0),
        2,
        per_image=images,
    )
    assert matrix == [[0, 0], [2, 8]] and images == [matrix]
    assert worker.evaluation(matrix, CLASSES[:1])["pixel_accuracy"] == pytest.approx(0.8)
