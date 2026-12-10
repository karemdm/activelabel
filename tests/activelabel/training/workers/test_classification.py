import json

import pytest
from PIL import Image
from sample_images import make_image
from worker_loader import load_worker

from activelabel.training.catalog.torchvision import _TV_CLASSIFIERS

run_failures = pytest.importorskip("activelabel.training.workers.run_failures")


@pytest.fixture(scope="module")
def worker():
    return load_worker("classification")


def test_worker_metrics(worker):
    truth, pred = [0, 0, 1, 1, 2], [0, 1, 1, 1, 0]
    ev = worker.evaluation(truth, pred, ["a", "b", "c"])
    assert ev["confusion_matrix"] == [[1, 1, 0], [0, 2, 0], [1, 0, 0]]
    assert ev["accuracy"] == pytest.approx(0.6)
    assert ev["per_class"]["a"] == {"precision": 0.5, "recall": 0.5, "f1": 0.5, "support": 2}
    assert ev["per_class"]["b"]["precision"] == pytest.approx(2 / 3) and ev["per_class"]["b"]["recall"] == 1
    assert ev["per_class"]["c"]["f1"] == 0
    assert ev["macro_f1"] == pytest.approx((0.5 + 0.8 + 0.0) / 3)
    assert worker.macro_f1([[2, 0], [0, 0]]) == 1.0  # a class absent everywhere does not count
    assert worker.accuracy([[0, 0], [0, 0]]) == 0.0


def test_worker_spec_and_head_path(worker, tmp_path):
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
        ({"fold": "all"}, "comes later"),
        ({"task": "detection"}, "classification"),
        ({"metric": "map"}, "metric"),
        ({"parts": {"train": [1], "val": []}}, "validation"),
    ):
        file.write_text(json.dumps({**spec, **change}))
        with pytest.raises(worker.SpecError, match=message):
            worker.load_spec(file)
    assert worker.head_path("resnet18") == "fc" and worker.head_path("mobilenet_v3_large") == "classifier.3"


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
    assert float(boxed[0, 0, 0]) == pytest.approx(0.0, abs=0.05)  # the band is the mean colour
    assert float(boxed[0, 8, 8]) > 2.0  # white, normalised
    assert float(worker.eval_transform(16, "stretch")(photo)[0, 0, 0]) > 2.0


# -- resuming an interrupted training (#321) ------------------------------------------


class Interrupted(Exception):
    """Stands for the app closing in the middle of a training."""


class Events:
    """Collects the events of a training; raises :class:`Interrupted` after the epoch ``stop``."""

    def __init__(self, stop=0):
        self.stop, self.seen = stop, []

    def __call__(self, event, **fields):
        self.seen.append((event, fields))
        if event == "epoch" and fields["epoch"] == self.stop:
            raise Interrupted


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


@pytest.mark.parametrize(
    ("model_id", "layer"),
    [
        ("mobilenet_v2", "Linear"),
        ("squeezenet1_1", "Conv2d"),
        ("densenet121", "Linear"),
        ("shufflenet_v2_x0_5", "Linear"),
        ("mnasnet0_5", "Linear"),
        ("efficientnet_b0", "Linear"),
    ],
)
def test_build_model_replaces_the_head_of_each_architecture(worker, model_id, layer):
    """#618: every architecture's classifier layer is found and gets one output per class."""
    spec = {
        "classes": ["a", "b", "c"],
        "model": model_id,
        "family": "torchvision",
        "params": {"image_size": 96},
    }
    model, head = worker.build_model(spec, False)
    assert type(head).__name__ == layer
    model.eval()
    with worker.torch.no_grad():
        assert tuple(model(worker.torch.zeros(1, 3, 96, 96)).shape) == (1, 3)


def test_networks_with_auxiliary_heads_give_plain_logits_in_training(worker):
    spec = {
        "classes": ["a", "b"],
        "model": "googlenet",
        "family": "torchvision",
        "params": {"image_size": 96},
    }
    model, _ = worker.build_model(spec, False)
    model.train()
    assert isinstance(model(worker.torch.zeros(2, 3, 96, 96)), worker.torch.Tensor)  # no GoogLeNetOutputs


def skip_weight_download(worker, monkeypatch):
    """Let torchvision build "pretrained" networks offline: the weights are neither fetched nor loaded."""
    monkeypatch.setattr(worker.torchvision.models.WeightsEnum, "get_state_dict", lambda self, **kw: {})
    monkeypatch.setattr(worker.torch.nn.Module, "load_state_dict", lambda self, state, *a, **kw: None)


#: RegNets compute their layer widths with tensors, which a network built without memory ("meta") cannot
#: read: they are built for real, except the largest (2.6 GB of weights).
BUILT_FOR_REAL = "regnet"
TOO_LARGE = ("regnet_y_128gf",)


@pytest.mark.parametrize(
    ("model_id", "side"), [(entry[0], entry[5]) for entry in _TV_CLASSIFIERS if entry[0] not in TOO_LARGE]
)
def test_every_catalog_network_builds_with_pretrained_weights(worker, monkeypatch, model_id, side):
    """#993: GoogLeNet and Inception V3 failed with "transfer" (their weights need the auxiliary heads)."""
    skip_weight_download(worker, monkeypatch)
    spec = {"classes": ["a", "b"], "model": model_id, "family": "torchvision", "params": {"image_size": side}}
    with worker.torch.device("cpu" if model_id.startswith(BUILT_FOR_REAL) else "meta"):
        model, head = worker.build_model(spec, True)
    assert head.out_channels == 2 if isinstance(head, worker.torch.nn.Conv2d) else head.out_features == 2
    if model_id in worker.NO_AUX:
        assert model.aux_logits is False
        assert all(getattr(model, name) is None for name in worker.NO_AUX[model_id])


def test_a_pretrained_googlenet_gives_plain_logits_in_training(worker, monkeypatch):
    skip_weight_download(worker, monkeypatch)
    spec = {
        "classes": ["a", "b"],
        "model": "googlenet",
        "family": "torchvision",
        "params": {"image_size": 96},
    }
    model, _ = worker.build_model(spec, True)
    model.train()
    assert tuple(model(worker.torch.zeros(2, 3, 96, 96)).shape) == (2, 2)


def test_networks_with_a_fixed_input_refuse_another_size(worker):
    for model_id, side in (("vit_b_32", 224), ("vit_h_14", 518), ("maxvit_t", 224)):
        spec = {
            "classes": ["a"],
            "model": model_id,
            "family": "torchvision",
            "params": {"image_size": side + 32},
        }
        with pytest.raises(worker.SpecError, match=f"only takes {side} pixel"):
            worker.build_model(spec, False)


class FakeTimm:
    """Stands for the timm package: records what it builds."""

    def __init__(self, torch) -> None:
        self.torch, self.calls = torch, []

    def create_model(self, name, pretrained, num_classes=1000):
        self.calls.append((name, pretrained, num_classes))
        model = self.torch.nn.Sequential(self.torch.nn.Flatten(), self.torch.nn.Linear(12, num_classes))
        model.pretrained_cfg = {"mean": (0.5, 0.5, 0.5), "std": (0.5, 0.5, 0.5)}
        model.get_classifier = lambda: model[1]
        return model


def test_a_timm_model_is_built_by_its_timm_name_with_its_own_normalisation(worker, monkeypatch):
    """#617: the worker asks timm for the network and reads the mean and std its weights expect."""
    fake = FakeTimm(worker.torch)
    monkeypatch.setattr(worker, "timm", fake)
    spec = {"classes": ["a", "b"], "model": "resnet50", "family": "timm", "params": {"image_size": 224}}
    model, head = worker.build_model(spec, True)
    assert fake.calls == [("resnet50", True, 2)] and head is model[1]
    assert worker.normalisation(model) == ((0.5, 0.5, 0.5), (0.5, 0.5, 0.5))
    assert worker.normalisation(worker.torch.nn.Linear(2, 2)) == (worker.MEAN, worker.STD)


def test_an_imagenet_network_keeps_its_published_classifier(worker, monkeypatch):
    """#728: a public classification model is the network as published, with its 1000 ImageNet outputs."""
    fake = FakeTimm(worker.torch)
    monkeypatch.setattr(worker, "timm", fake)
    model = worker.imagenet_network({"model": "convnext_tiny", "family": "timm"})
    assert fake.calls == [("convnext_tiny", True, 1000)] and model[1].out_features == 1000
    asked = []
    monkeypatch.setattr(
        worker.torchvision.models, "tiny_net", lambda weights: asked.append(weights) or "net", raising=False
    )
    assert worker.imagenet_network({"model": "tiny_net", "family": "torchvision"}) == "net"
    assert asked == ["DEFAULT"]
    with pytest.raises(worker.SpecError, match="no model 'nope'"):
        worker.imagenet_network({"model": "nope", "family": "torchvision"})
    monkeypatch.setattr(worker, "timm", None)
    with pytest.raises(ImportError, match="timm is not installed"):
        worker.imagenet_network({"model": "convnext_tiny", "family": "timm"})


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


def test_the_test_part_keeps_its_classes_and_the_interval_of_the_metric(worker, tmp_path):
    truth = [0, 1, 2] * 10
    predicted = [0, 1, 2] * 8 + [1, 2, 0] * 2
    test = {"classes": ["a", "b", "c"]}
    worker.add_test_ci(tmp_path, test, truth, predicted, "macro_f1")
    assert test["ci"]["metric"] == "macro_f1" and test["ci"]["low"] <= 0.8 <= test["ci"]["high"]
    saved = json.loads((tmp_path / "test_images.json").read_text(encoding="utf-8"))
    assert saved == {"task": "classification", "truth": truth, "predicted": predicted}
    alone = {"classes": ["a"]}
    worker.add_test_ci(tmp_path, alone, [0], [0], "accuracy")  # one image: no interval
    assert "ci" not in alone
