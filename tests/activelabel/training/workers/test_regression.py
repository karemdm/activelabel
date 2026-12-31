"""The regression worker (#619): its metrics, normalization and loss, and a short training on CPU."""

import json

import pytest
from sample_images import make_image
from worker_loader import load_worker


@pytest.fixture(scope="module")
def worker():
    return load_worker("regression")


def items(tmp_path, values):
    """Images with ``values`` (one list per image)."""
    paths = [make_image(tmp_path / f"i{k}.png", seed=k, fmt="PNG") for k in range(len(values))]
    return [{"path": str(p), "values": v} for p, v in zip(paths, values, strict=True)]


def spec_of(tmp_path, parts, **extra):
    params = {
        "epochs": 2,
        "batch_size": 2,
        "lr": 0.01,
        "optimizer": "adamw",
        "weight_decay": 0.0,
        "scheduler": "plateau",
        "warmup_epochs": 0,
        "image_size": 32,
        "resize": "stretch",
        "augmentation": "light",
        "patience": 0,
        "seed": 3,
        "start": "scratch",
        "backbone_lr_factor": 0.1,
        "amp": "auto",
        "loss": "huber",
        "huber_delta": 1.0,
    }
    return {
        "task": "regression",
        "model": "resnet18",
        "family": "torchvision",
        "start": "scratch",
        "params": params,
        "seed": 3,
        "metric": "rmse",
        "lower_is_better": True,
        "classes": ["age", "height"],
        "fold": None,
        "parts": parts,
        "output_dir": str(tmp_path / "out"),
        "device": "cpu",
        "augmentations": [{"name": "hflip", "params": {"p": 0.5}}],
        "digest": "d",
        **extra,
    }


def test_target_stats_skip_unknown_values_and_keep_a_spread_of_1(worker):
    means, stds = worker.target_stats([{"values": [2.0, None]}, {"values": [4.0, None]}], 2)
    assert means == [3.0, 0.0] and stds == [1.0, 1.0]
    means, stds = worker.target_stats([{"values": [0.0]}, {"values": [10.0]}], 1)
    assert means == [5.0] and stds == [5.0]


def test_the_loss_counts_only_known_values(worker):
    torch = worker.torch
    output = torch.tensor([[1.0, 5.0], [0.0, 0.0]])
    target = torch.tensor([[0.0, 0.0], [2.0, 0.0]])
    mask = torch.tensor([[1.0, 0.0], [1.0, 0.0]])
    assert float(worker.MaskedLoss("mse")(output, target, mask)) == pytest.approx((1 + 4) / 2)
    assert float(worker.MaskedLoss("mae")(output, target, mask)) == pytest.approx((1 + 2) / 2)
    assert float(worker.MaskedLoss("huber", 1.0)(output, target, mask)) == pytest.approx((0.5 + 1.5) / 2)
    with pytest.raises(ValueError, match="Unknown loss"):
        worker.MaskedLoss("hinge")


def test_load_spec_checks_what_the_worker_trains(worker, tmp_path):
    base = spec_of(tmp_path, {"train": [1], "val": [1]})
    file = tmp_path / "spec.json"
    file.write_text(json.dumps(base))
    assert worker.load_spec(file)["task"] == "regression"
    for change, message in (
        ({"task": "classification"}, "regression"),
        ({"metric": "accuracy"}, "metric"),
        ({"params": {**base["params"], "loss": "focal"}}, "loss"),
        ({"classes": []}, "target"),
        ({"fold": "all"}, "is not supported"),
        ({"parts": {"train": [1], "val": []}}, "validation"),
    ):
        file.write_text(json.dumps({**base, **change}))
        with pytest.raises(worker.SpecError, match=message):
            worker.load_spec(file)


def test_a_short_training_keeps_the_best_epoch_and_the_normalisation(worker, tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(worker, "emit", lambda event, **fields: seen.append((event, fields)))
    data = items(tmp_path, [[float(20 + k), 1.5 + k / 10] for k in range(6)] + [[30.0, None], [40.0, 1.9]])
    results = worker.train(spec_of(tmp_path, {"train": data[:4], "val": data[4:6], "test": data[6:]}))
    assert results["epochs_run"] == 2 and results["metric"] == "rmse"
    assert set(results["val"]) >= {"loss", "mae", "rmse", "r2", "per_target", "points", "targets"}
    assert results["val"]["images"] == 2 and results["test"]["images"] == 2  # the n of their numbers (#4235)
    assert set(results["val"]["cis"]) <= {"mae", "rmse", "r2", "mae_norm", "rmse_norm"}
    assert results["test"]["per_target"]["height"]["count"] == 1  # the missing value is not scored
    # the values of each test image are kept, and the interval is of the selection value (#964)
    assert (
        json.loads((tmp_path / "out" / "test_images.json").read_text(encoding="utf-8"))["task"]
        == "regression"
    )
    assert results["test"].get("ci") is None or results["test"]["ci"]["metric"] == "rmse_norm"
    epochs = [f for e, f in seen if e == "epoch"]
    assert {"val_rmse", "val_mae", "val_r2", "val_rmse_norm", "val_mae_norm"} <= set(epochs[0])
    assert epochs[0]["selection"] == "rmse_norm"  # two targets: the run is shown by it (#2598)
    # two targets: the best epoch is the one of the lowest normalized error (#885), not of the plain RMSE
    assert results["selection"] == "rmse_norm" and "rmse_norm" in results["val"]
    assert results["best_epoch"] in {f["epoch"] for f in epochs}
    state = worker.torch.load(tmp_path / "out" / "best.pt", weights_only=False)
    assert state["task"] == "regression" and state["target_mean"] == pytest.approx([21.5, 1.65])
    # the spread of each target in the training part, that an evaluation normalizes by too (#2598)
    assert results["target_std"] == pytest.approx(
        dict(zip(["age", "height"], state["target_std"], strict=True))
    )
    assert json.loads((tmp_path / "out" / "results.json").read_text())["best_epoch"] == results["best_epoch"]


def test_the_loss_of_a_batch_for_the_memory_probe_uses_the_mask(worker):
    torch = worker.torch
    model = torch.nn.Linear(2, 2)
    batch = (torch.ones(3, 2), torch.zeros(3, 2), torch.tensor([[1.0, 0.0]] * 3))
    loss = worker.batch_loss(model, batch, "cpu", worker.MaskedLoss("mse"))
    expected = float(model(batch[0])[:, 0].pow(2).mean())
    assert float(loss) == pytest.approx(expected)


def test_the_training_loader_never_ends_with_one_image(worker):
    """#998: the same guard as the other training loaders."""
    items = [{"path": "x.png", "values": [1.0]}] * 5
    gen, stats = worker.torch.Generator(), ([0.0], [1.0])
    assert len(worker.make_loader(items, None, True, stats, 4, 0, gen)) == 1
    assert len(worker.make_loader(items, None, False, stats, 4, 0, gen)) == 2


def test_the_loader_processes_last_the_whole_training(worker):
    """#3501: new loader processes at every epoch cost seconds on Windows; without processes there is none."""
    items = [{"path": "x.png", "values": [1.0]}] * 5
    gen, stats = worker.torch.Generator(), ([0.0], [1.0])
    assert worker.make_loader(items, None, True, stats, 4, 2, gen).persistent_workers
    assert not worker.make_loader(items, None, True, stats, 4, 0, gen).persistent_workers
