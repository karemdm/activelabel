import json

import pytest
from PIL import Image
from sample_images import make_image
from worker_loader import load_worker

run_failures = pytest.importorskip("activelabel.training.workers.run_failures")


@pytest.fixture(scope="module")
def worker():
    return load_worker("classification")


def test_worker_spec(worker, tmp_path):
    spec = {
        "task": "classification",
        "model": "resnet18",
        "family": "torchvision",
        "start": "transfer",
        "params": {},
        "classes": ["a"],
        "parts": {"train": [1], "val": [1]},
        "output_dir": "x",
        "metric": "accuracy",
    }
    file = tmp_path / "spec.json"
    file.write_text(json.dumps(spec))
    assert worker.load_spec(file)["model"] == "resnet18"
    for change, message in (
        ({"fold": "all"}, "is not supported"),
        ({"task": "detection"}, "classification"),
        ({"metric": "map"}, "metric"),
        ({"parts": {"train": [1], "val": []}}, "validation"),
    ):
        file.write_text(json.dumps({**spec, **change}))
        with pytest.raises(worker.SpecError, match=message):
            worker.load_spec(file)


def test_worker_dataset_needs_torch(worker, tmp_path):
    pytest.importorskip("torch")
    transforms = pytest.importorskip("torchvision.transforms")
    image = make_image(tmp_path / "i.png", fmt="PNG")
    data = worker.ImageDataset([{"path": str(image), "label": 1}], transforms.ToTensor())
    tensor, label = data[0]
    assert label == 1 and tensor.shape[0] == 3


def test_eval_transform_uses_the_resize_policy(worker):
    photo = Image.new("RGB", (64, 32), (255, 255, 255))
    boxed = worker.eval_transform(16, "letterbox")(photo)
    assert tuple(boxed.shape) == (3, 16, 16)
    assert float(boxed[0, 0, 0]) == pytest.approx(0.0, abs=0.05)  # the band is the mean color
    assert float(boxed[0, 8, 8]) > 2.0  # white, normalized
    assert float(worker.eval_transform(16, "stretch")(photo)[0, 0, 0]) > 2.0


# -- resuming an interrupted training (#321) ------------------------------------------


class Interrupted(Exception):
    """Stands for the app closing in the middle of a training."""


class Events:
    """Collects the events of a training; raises :class:`Interrupted` after the epoch ``stop``.

    The stop comes with the next event, once ``last.pt`` holds the epoch (it is written after the epoch is
    reported, #4522).
    """

    def __init__(self, stop=0):
        self.stop, self.seen, self.due = stop, [], False

    def __call__(self, event, **fields):
        if self.due:
            self.due = False
            raise Interrupted
        self.seen.append((event, fields))
        self.due = event == "epoch" and fields["epoch"] == self.stop


def small_spec(tmp_path, folder):
    paths = [make_image(tmp_path / f"i{k}.png", seed=k, fmt="PNG") for k in range(8)]
    items = [{"path": str(p), "label": k % 2} for k, p in enumerate(paths)]
    params = {
        "epochs": 3,
        "batch_size": 4,
        "lr": 0.01,
        "optimizer": "adamw",
        "weight_decay": 0.0,
        "scheduler": "plateau",
        "warmup_epochs": 1,
        "image_size": 32,
        "resize": "letterbox",
        "augmentation": "light",
        "patience": 0,
        "seed": 3,
        "start": "scratch",
        "backbone_lr_factor": 0.1,
        "amp": "auto",
        "label_smoothing": 0.0,
    }
    return {
        "task": "classification",
        "model": "resnet18",
        "family": "torchvision",
        "start": "scratch",
        "params": params,
        "seed": 3,
        "metric": "accuracy",
        "classes": ["a", "b"],
        "fold": None,
        "parts": {"train": items[:6], "val": items[6:]},
        "output_dir": str(tmp_path / folder),
        "device": "cpu",
        "augmentations": [{"name": "hflip", "params": {"p": 0.5}}],
        "digest": "d1",
    }


def epochs_of(events):
    return [
        (f["epoch"], round(f["train_loss"], 6), round(f["val_loss"], 6))
        for e, f in events.seen
        if e == "epoch"
    ]


def test_a_resumed_training_ends_like_a_continuous_one(worker, tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    whole = Events()
    monkeypatch.setattr(worker, "emit", whole)
    continuous = worker.train(small_spec(tmp_path, "whole"))

    first = Events(stop=2)
    monkeypatch.setattr(worker, "emit", first)
    spec = small_spec(tmp_path, "cut")
    with pytest.raises(Interrupted):
        worker.train(spec)
    second = Events()
    monkeypatch.setattr(worker, "emit", second)
    resumed = worker.train({**spec, "resume": True})

    assert ("resumed", {"epoch": 2}) in second.seen
    assert epochs_of(first) + epochs_of(second) == epochs_of(whole)
    assert resumed["val"] == continuous["val"] and resumed["best_epoch"] == continuous["best_epoch"]
    a = torch.load(tmp_path / "whole" / "last.pt", weights_only=False)["state_dict"]
    b = torch.load(tmp_path / "cut" / "last.pt", weights_only=False)["state_dict"]
    assert all(torch.equal(a[k], b[k]) for k in a)


def test_a_resume_after_early_stopping_goes_straight_to_the_results(worker, tmp_path, monkeypatch):
    """#4309: cut between the early stopping and results.json, the resume trains no more epochs."""
    torch = pytest.importorskip("torch")
    spec = small_spec(tmp_path, "cut")
    spec["params"] = {**spec["params"], "patience": 1}
    monkeypatch.setattr(worker, "emit", Events(stop=2))
    with pytest.raises(Interrupted):
        worker.train(spec)
    last = tmp_path / "cut" / "last.pt"
    checkpoint = torch.load(last, weights_only=False)
    checkpoint["resume"]["since_best"] = 1  # the epoch 2 reached the patience
    best = checkpoint["resume"]["best"]["epoch"]
    torch.save(checkpoint, last)
    second = Events()
    monkeypatch.setattr(worker, "emit", second)
    resumed = worker.train({**spec, "resume": True})
    assert not [e for e, _ in second.seen if e == "epoch"]
    assert resumed["best_epoch"] == best and resumed["epochs_run"] == 2 and resumed["stopped_early"] is True


def test_resume_refuses_a_changed_training_or_no_checkpoint(worker, tmp_path, monkeypatch):
    monkeypatch.setattr(worker, "emit", Events(stop=1))
    spec = small_spec(tmp_path, "run")
    with pytest.raises(run_failures.CodedFailure, match="no checkpoint"):
        worker.train({**spec, "resume": True})
    with pytest.raises(Interrupted):
        worker.train(spec)
    with pytest.raises(run_failures.CodedFailure) as changed:
        worker.train({**spec, "resume": True, "digest": "other"})
    assert changed.value.code == "resume_config_changed"


def test_accumulation_trains_and_reports_the_effective_batch(worker, tmp_path, monkeypatch):
    """#319: with accumulate=2 the training runs and says its effective batch."""
    events = Events()
    monkeypatch.setattr(worker, "emit", events)
    spec = small_spec(tmp_path, "accumulated")
    spec["params"] = {**spec["params"], "accumulate": 2}
    assert worker.train(spec)["epochs_run"] == 3
    setup = {k: v for e, f in events.seen if e == "setup" for k, v in f.items()}
    assert setup["accumulate"] == 2 and setup["effective_batch"] == 2 * setup["batch_size"]


def test_with_ema_the_saved_model_is_the_average_and_a_resume_ends_alike(worker, tmp_path, monkeypatch):
    """#330: best.pt holds the averaged weights; a resumed run with EMA and clipping ends like a whole one."""
    torch = pytest.importorskip("torch")
    monkeypatch.setattr(
        worker.scheduling, "improves", lambda *a, **k: True
    )  # every epoch is the best: the last
    options = {"ema": True, "grad_clip": 1.0}
    whole = Events()
    monkeypatch.setattr(worker, "emit", whole)
    spec = small_spec(tmp_path, "whole")
    spec["params"] = {**spec["params"], **options}
    worker.train(spec)
    last = torch.load(tmp_path / "whole" / "last.pt", weights_only=False)
    best = torch.load(tmp_path / "whole" / "best.pt", weights_only=False)["state_dict"]
    average = last["resume"]["ema"]["weights"]
    assert all(torch.equal(best[k], average[k]) for k in best)
    assert any(not torch.equal(best[k], last["state_dict"][k]) for k in best)
    setup = {k: v for e, f in whole.seen if e == "setup" for k, v in f.items()}
    assert setup["ema"] is True and setup["grad_clip"] == 1.0

    first = Events(stop=2)
    monkeypatch.setattr(worker, "emit", first)
    cut = small_spec(tmp_path, "cut")
    cut["params"] = {**cut["params"], **options}
    with pytest.raises(Interrupted):
        worker.train(cut)
    second = Events()
    monkeypatch.setattr(worker, "emit", second)
    worker.train({**cut, "resume": True})
    assert epochs_of(first) + epochs_of(second) == epochs_of(whole)


def test_two_deterministic_trainings_give_the_same_metrics(worker, tmp_path, monkeypatch):
    """#327: the same configuration with deterministic on gives the same results on the CPU, and says so."""
    events = Events()
    monkeypatch.setattr(worker, "emit", events)
    results = []
    try:
        for folder in ("one", "two"):
            spec = small_spec(tmp_path, folder)
            spec["params"] = {**spec["params"], "deterministic": True}
            results.append(worker.train(spec))
    finally:
        worker.options.make_deterministic(False)
    assert results[0]["val"] == results[1]["val"] and results[0]["best_epoch"] == results[1]["best_epoch"]
    record = next(f["reproducibility"] for e, f in events.seen if e == "setup" and "reproducibility" in f)
    assert record["seed"] == 3 and record["deterministic"] is True


# -- class imbalance (#147) ------------------------------------------------------------


def test_training_with_balanced_sampling_says_so(worker, tmp_path, monkeypatch):
    """#328: the training part is drawn by class; the run records it in setup."""
    events = Events()
    monkeypatch.setattr(worker, "emit", events)
    spec = small_spec(tmp_path, "sampled")
    spec["params"] = {**spec["params"], "sampling": "balanced"}
    assert worker.train(spec)["epochs_run"] == 3
    assert any(e == "log" and f["message"].startswith("Sampling: balanced") for e, f in events.seen)
    assert {k: v for e, f in events.seen if e == "setup" for k, v in f.items()}["sampling"] == "balanced"


def test_label_counts(worker):
    items = [{"label": 0}, {"label": 1}, {"label": 1}]
    assert worker.label_counts(items, 3) == [1, 2, 0]


def test_training_with_inverse_weights_and_focal_loss(worker, tmp_path, monkeypatch):
    events = Events()
    monkeypatch.setattr(worker, "emit", events)
    spec = small_spec(tmp_path, "imbalanced")
    spec["params"] = {**spec["params"], "class_weights": "inverse", "loss": "focal", "focal_gamma": 1.5}
    results = worker.train(spec)
    assert results["epochs_run"] == 3
    assert any(e == "log" and "Class weights" in f["message"] for e, f in events.seen)


# -- metrics where lower is better (#619) -----------------------------------------------


class Scripted:
    """Stands for ``evaluation``: gives the selection metric of each epoch from a list."""

    def __init__(self, values):
        self.values = list(values)

    def __call__(self, truth, predicted, classes):
        value = self.values.pop(0)
        return {"accuracy": value, "macro_f1": value, "per_class": {}, "confusion_matrix": []}


@pytest.mark.parametrize(("lower", "best"), [(True, 2), (False, 1)])
def test_the_best_epoch_follows_the_direction_of_the_metric(worker, tmp_path, monkeypatch, lower, best):
    pytest.importorskip("torch")
    monkeypatch.setattr(worker, "emit", Events())
    monkeypatch.setattr(worker, "evaluation", Scripted([0.5, 0.2, 0.4]))
    spec = {**small_spec(tmp_path, f"dir{lower}"), "lower_is_better": lower}
    assert worker.train(spec)["best_epoch"] == best


def test_fold_epoch_last_keeps_the_last_epoch_with_its_values(worker, tmp_path, monkeypatch):
    """#980: no choice by the validation; the results say which epoch was kept."""
    pytest.importorskip("torch")
    monkeypatch.setattr(worker, "emit", Events())
    monkeypatch.setattr(worker, "evaluation", Scripted([0.5, 0.9, 0.4, 0.3]))
    spec = small_spec(tmp_path, "last")
    spec["params"] = {**spec["params"], "fold_epoch": "last"}
    results = worker.train(spec)
    assert results["best_epoch"] == results["epochs_run"] == spec["params"]["epochs"]
    assert results["fold_epoch"] == "last" and results["val"]["accuracy"] == 0.4


def test_the_training_loader_never_ends_with_one_image(worker):
    """#998: 5 images in batches of 4 left a batch of 1, which batch norm cannot train on."""
    items = [{"path": "x.png", "label": 0}] * 5
    gen = worker.torch.Generator()
    assert len(worker.make_loader(items, None, True, 4, 0, gen)) == 1
    assert len(worker.make_loader(items, None, False, 4, 0, gen)) == 2
    assert len(worker.make_loader(items, None, True, 4, 0, gen, weights=[1.0] * 5)) == 1


def test_the_loader_processes_last_the_whole_training(worker):
    """#3501: new loader processes at every epoch cost seconds on Windows; without processes there is none."""
    items = [{"path": "x.png", "label": 0}] * 5
    gen = worker.torch.Generator()
    assert worker.make_loader(items, None, True, 4, 2, gen).persistent_workers
    assert not worker.make_loader(items, None, True, 4, 0, gen).persistent_workers
