"""The Ultralytics worker, with a fake ``YOLO`` (no ultralytics is installed: see scripts/yolo_smoke.py)."""

import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from worker_loader import load_worker
from yolo_cases import CLASSES, fake_metrics, make_spec

from activelabel.training.catalog.registry import get_model

torch = pytest.importorskip("torch", reason="the YOLO worker needs torch (CI job 'training workers')")

from activelabel.training.workers import yolo_checkpoint  # noqa: E402
from activelabel.training.workers.coco_metrics import DetectionEvaluation  # noqa: E402

run_failures = pytest.importorskip("activelabel.training.workers.run_failures")

common = pytest.importorskip("activelabel.training.workers.common", reason="common imports torch")


@pytest.fixture(scope="module")
def w():
    return load_worker("yolo")


# -- a fake of the parts of ultralytics the worker uses ----------------------------------------


def fake_result(boxes=(), scores=(), labels=(), masks=None, keypoints=None):
    """An Ultralytics ``Results`` of one photo (pixel boxes, 0-based labels)."""
    return SimpleNamespace(
        boxes=SimpleNamespace(
            xyxy=torch.tensor(boxes, dtype=torch.float32).reshape(-1, 4),
            conf=torch.tensor(scores, dtype=torch.float32).reshape(-1),
            cls=torch.tensor(labels, dtype=torch.float32).reshape(-1),
        ),
        masks=None if masks is None else SimpleNamespace(data=torch.tensor(np.float32(masks))),
        keypoints=None if keypoints is None else SimpleNamespace(data=torch.tensor(keypoints)),
    )


class FakeYOLO:
    """Stands in for ``ultralytics.YOLO``: trains ``len(curve)`` epochs, one metric value per epoch."""

    curve = [0.2, 0.5, 0.4, 0.3, 0.2]
    task = "detection"
    saved_first = False  # whether the model save comes before the validation callback
    failure: Exception | None = None
    instances: list = []
    answers: list = []  # the fake ``Results`` of each predicted photo, in order (none left: no detections)
    layers = 23  # layers of the network (``model.model.model``): a YOLOv8 detector has 23
    box_losses: list = []  # the validation box loss of each epoch (none: Ultralytics' metrics have none)

    def __init__(self, weights):
        self.weights = weights
        self.model = SimpleNamespace(model=[None] * FakeYOLO.layers)
        self.predicted = []
        self.callbacks = {}
        self.train_kwargs = None
        self.val_kwargs = None
        self.data_seen = None
        FakeYOLO.instances.append(self)

    def add_callback(self, name, function):
        self.callbacks[name] = function

    def train(self, **kwargs):
        self.train_kwargs = kwargs
        if FakeYOLO.failure is not None:
            raise FakeYOLO.failure
        if kwargs.get("resume"):
            args = torch.load(Path(self.weights), weights_only=False)["train_args"]
            start, project, epochs = int(args["epoch"]) + 1, args["project"], int(args["epochs"])
            self.data_seen = args["data"]
        else:
            start, project, epochs = 0, kwargs["project"], kwargs["epochs"]
        wdir = Path(project) / "yolo" / "weights"
        wdir.mkdir(parents=True, exist_ok=True)
        trainer = SimpleNamespace(
            epochs=epochs,
            train_loader=[0, 1, 2],
            label_loss_items=lambda tloss: {"box": 1.0, "cls": 0.5},
            tloss=None,
            lr={"lr/pg0": 0.01},
            last=wdir / "last.pt",
            stop=False,
            epoch=0,
            validator=SimpleNamespace(metrics=None),
        )
        order = (
            ("on_model_save", "on_fit_epoch_end")
            if self.saved_first
            else ("on_fit_epoch_end", "on_model_save")
        )
        for epoch in range(start, min(epochs, len(self.curve))):
            trainer.epoch = epoch
            self.callbacks["on_train_epoch_start"](trainer)
            for _ in range(3):
                self.callbacks["on_train_batch_end"](trainer)
            trainer.validator.metrics = fake_metrics(self.curve[epoch], self.task)
            trainer.metrics = {"val/box_loss": FakeYOLO.box_losses[epoch]} if FakeYOLO.box_losses else {}
            checkpoint = {"epoch": epoch, "epochs": epochs, "train_args": {**kwargs, "epoch": epoch}}
            torch.save(checkpoint, trainer.last)
            for name in order:
                self.callbacks[name](trainer)
            if trainer.stop:
                break

    def predict(self, source, **kwargs):
        self.predicted.append((source.shape, kwargs))
        return [FakeYOLO.answers.pop(0) if FakeYOLO.answers else fake_result()]

    def val(self, **kwargs):
        self.val_kwargs = kwargs
        return fake_metrics(0.77, FakeYOLO.task)


@pytest.fixture
def fake(w, monkeypatch, tmp_path):
    FakeYOLO.instances = []
    FakeYOLO.failure = None
    FakeYOLO.saved_first = False
    FakeYOLO.curve = [0.2, 0.5, 0.4, 0.3, 0.2]
    FakeYOLO.task = "detection"
    FakeYOLO.answers = []
    FakeYOLO.layers = 23
    FakeYOLO.box_losses = []
    settings = SimpleNamespace(updated=[], update=lambda data: settings.updated.append(data))
    monkeypatch.setattr(w, "YOLO", FakeYOLO)
    monkeypatch.setattr(w, "settings", settings)
    monkeypatch.chdir(tmp_path)
    return settings


def events(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]


# -- pure helpers ----------------------------------------


def test_load_spec_checks_the_worker_can_train_it(w, tmp_path):
    spec = make_spec(tmp_path)
    file = tmp_path / "spec.json"
    file.write_text(json.dumps(spec))
    assert w.load_spec(file)["model"] == "yolov8n"
    for change, message in (
        ({"task": "classification"}, "accuracy, macro_f1"),  # its metrics are not those of boxes
        ({"task": "semantic"}, "not semantic"),
        ({"family": "torchvision"}, "not torchvision"),
        ({"start": "x"}, "Unknown start"),
        ({"metric": "accuracy"}, "metric"),
        ({"fold": "all"}, "all folds"),
        ({"parts": {"train": [1], "val": []}}, "validation"),
        ({"task": "keypoints", "num_keypoints": 0}, "no keypoints"),
    ):
        file.write_text(json.dumps({**spec, **change}))
        with pytest.raises(w.SpecError, match=message):
            w.load_spec(file)
    file.write_text(json.dumps({k: v for k, v in spec.items() if k != "classes"}))
    with pytest.raises(w.SpecError, match="no 'classes'"):
        w.load_spec(file)


def test_device_weights_and_schedule(w):
    assert [w.device_arg(d) for d in ("cpu", "mps", "cuda", "cuda:1")] == ["cpu", "mps", "0", "1"]
    assert w.weights_name("yolov8n", "transfer") == "yolov8n.pt" == w.weights_name("yolov8n", "finetune")
    assert w.weights_name("yolo11s-seg", "scratch") == "yolo11s-seg.yaml"
    assert w.schedule_args("cosine") == ({"cos_lr": True, "lrf": 0.01}, None)
    assert w.schedule_args("none") == ({"cos_lr": False, "lrf": 1.0}, None)
    assert w.schedule_args("onecycle") == ({"cos_lr": False, "lrf": 0.01}, "onecycle")


def test_augmentation_args_follow_the_techniques(w):
    off, flip, unsupported = w.augmentation_args([], False, "detection", 0)
    assert off["fliplr"] == off["hsv_v"] == off["degrees"] == off["scale"] == off["mosaic"] == 0.0
    assert flip is None and unsupported == []
    techniques = [
        {"name": "hflip", "params": {"p": 0.3}},
        {"name": "vflip", "params": {"p": 0.2}},
        {"name": "rotation", "params": {"degrees": 12.0}},
        {"name": "scale_jitter", "params": {"scale_min": 0.75, "scale_max": 1.5}},
        {"name": "translate", "params": {"fraction": 0.2}},
        {
            "name": "color_jitter",
            "params": {"brightness": 0.4, "saturation": 0.3, "hue": 0.1, "contrast": 0.2},
        },
        {"name": "blur", "params": {}},
        {"name": "grayscale", "params": {}},
    ]
    args, _, unsupported = w.augmentation_args(techniques, True, "detection", 0)
    assert (args["fliplr"], args["flipud"], args["degrees"], args["translate"]) == (0.3, 0.2, 12.0, 0.2)
    assert args["scale"] == (0.75, 1.5) and (args["hsv_h"], args["hsv_s"], args["hsv_v"]) == (0.1, 0.3, 0.4)
    assert args["mosaic"] == 1.0 and unsupported == ["blur", "grayscale"]


def test_a_classifier_gets_only_the_augmentations_it_chose(w):
    off, _, _ = w.augmentation_args([], False, "classification", 0)
    # not Ultralytics' own extras
    assert off["auto_augment"] is None and off["erasing"] == 0.0 and off["scale"] == 0.0
    techniques = [
        {"name": "random_resized_crop", "params": {"scale_min": 0.6}},
        {"name": "randaugment", "params": {}},
        {"name": "random_erasing", "params": {"p": 0.3}},
        {"name": "rotation", "params": {"degrees": 15.0}},
        {"name": "trivialaugment", "params": {}},
        {"name": "mixup", "params": {}},
    ]
    args, _, unsupported = w.augmentation_args(techniques, False, "classification", 0)
    assert args["scale"] == pytest.approx(0.4) and args["auto_augment"] == "randaugment"
    assert args["erasing"] == 0.3
    assert args["degrees"] == 0.0 and unsupported == ["rotation", "trivialaugment", "mixup"]


def test_a_zoom_range_reaches_ultralytics_as_it_was_chosen(w):
    zoom = [{"name": "scale_jitter", "params": {"scale_min": 1.0, "scale_max": 3.0}}]
    # not 1 ± 2, which Ultralytics refuses (above 1)
    assert w.augmentation_args(zoom, False, "detection", 0)[0]["scale"] == (1.0, 3.0)


def test_pose_flip_pairs_become_the_flip_index(w):
    flip = [{"name": "hflip", "params": {"p": 0.5, "flip_pairs": [[0, 2]]}}]
    _, index, _ = w.augmentation_args(flip, False, "keypoints", 4)
    assert index == [2, 1, 0, 3]
    assert w.augmentation_args([], False, "keypoints", 3)[1] == [0, 1, 2]


# -- the dataset ----------------------------------------


# -- training with the fake ----------------------------------------


def test_training_reports_the_same_events_and_files_as_the_other_workers(w, fake, tmp_path, capsys):
    spec = make_spec(tmp_path, epochs=3, mosaic=True, close_mosaic=2, warmup_epochs=1)
    results = w.train(spec)
    out = Path(spec["output_dir"])
    seen = events(capsys)
    epochs = [e for e in seen if e["event"] == "epoch"]
    assert [e["epoch"] for e in epochs] == [1, 2, 3] and all(e["checkpoint"] for e in epochs)
    assert [e["best"] for e in epochs] == [True, True, False]
    assert epochs[1]["val_map50_95"] == 0.5 and epochs[1]["train_loss"] == 1.5 and epochs[1]["lr"] == 0.01
    assert {"val_map50", "seconds", "epochs"} <= set(epochs[0])
    assert {"setup", "log", "progress"} <= {e["event"] for e in seen}
    assert any(e["event"] == "progress" and e["step"] == 3 and e["steps"] == 3 for e in seen)
    assert results["best_epoch"] == 2 and results["epochs_run"] == 3 and results["stopped_early"] is False
    assert (
        results["val"]["ultralytics"]["map50_95"] == 0.5
        and results["val"]["classes"] == CLASSES
        and results["test"] is None
    )
    assert results["map_source"] == "coco" and results["val"]["map50_95"] == 0.0  # the fake detects nothing
    assert set(results["val"]["cis"]) <= {"map50", "map50_95"}  # each mAP with its interval (#4235)
    assert json.loads((out / "results.json").read_text()) == results
    assert (out / "last.pt").exists() and (out / "best.pt").exists()
    state = json.loads((out / "yolo_state.json").read_text())
    assert state["epoch"] == 3 and state["digest"] == "d1" and state["best"]["epoch"] == 2
    assert not (out / "yolo").exists() and not list(tmp_path.glob("yolo-data-*"))  # temporary files are gone
    assert fake.updated == [{"sync": False}]


def test_the_best_checkpoint_is_the_best_epoch_by_the_selection_metric(w, fake, tmp_path):
    torch = pytest.importorskip("torch")
    w.train(make_spec(tmp_path, epochs=3))
    best = torch.load(tmp_path / "out" / "best.pt", weights_only=False)
    last = torch.load(tmp_path / "out" / "last.pt", weights_only=False)
    assert best["epoch"] == 1 and last["epoch"] == 2  # zero-based: epoch 2 was the best, epoch 3 the last
    spec = make_spec(tmp_path, epochs=3)
    spec["metric"] = "map50"
    spec["output_dir"] = str(tmp_path / "out50")
    assert w.train(spec)["metric"] == "map50"


@pytest.mark.parametrize(
    ("task", "box_losses", "best"),
    [
        ("detection", [1.9, 1.4, 1.6], 2),  # a tie goes to the epoch whose boxes overlap the truth more
        ("instance", [1.9, 1.9, 1.2], 3),
        ("keypoints", [1.4, 1.4, 1.4], 1),  # still tied: the first epoch stays
        ("detection", [], 1),  # no box loss: the first epoch stays
    ],
)
def test_a_tie_of_the_validation_goes_to_the_lower_box_loss(w, fake, tmp_path, task, box_losses, best):
    """#4239, as the CL's #5204: the same mAP in every epoch, the IoU loss of the boxes decides."""
    FakeYOLO.curve, FakeYOLO.task, FakeYOLO.box_losses = [0.4, 0.4, 0.4], task, box_losses
    model = {"detection": "yolov8n", "instance": "yolov8n-seg", "keypoints": "yolov8n-pose"}[task]
    assert w.train(make_spec(tmp_path, model=model, task=task, epochs=3))["best_epoch"] == best


def test_the_tie_of_a_yolo_epoch_is_its_box_loss_turned_around(w):
    assert w.box_loss_tie({"val/box_loss": 1.2345678, "val/cls_loss": 0.5}) == -1.23457
    assert w.box_loss_tie({}) is None and w.box_loss_tie(None) is None


def test_the_train_arguments_carry_the_options(w, fake, tmp_path):
    spec = make_spec(
        tmp_path,
        epochs=2,
        lr=0.02,
        optimizer="adamw",
        weight_decay=0.001,
        scheduler="cosine",
        warmup_epochs=2,
        mosaic=False,
        close_mosaic=1,
        seed=7,
        batch_size=4,
        patience=3,
    )
    w.train(spec)
    kwargs = FakeYOLO.instances[0].train_kwargs
    assert FakeYOLO.instances[0].weights == "yolov8n.pt"
    assert (kwargs["epochs"], kwargs["imgsz"], kwargs["batch"], kwargs["device"]) == (2, 64, 4, "cpu")
    assert kwargs["optimizer"] == "AdamW" and kwargs["lr0"] == 0.02 and kwargs["weight_decay"] == 0.001
    assert kwargs["warmup_epochs"] == 2.0 and kwargs["cos_lr"] is True and kwargs["seed"] == 7
    assert kwargs["workers"] == 0 and kwargs["mosaic"] == 0.0 and kwargs["close_mosaic"] == 1
    assert kwargs["amp"] is False and kwargs["fliplr"] == 0.5
    assert kwargs["patience"] == 0  # the worker stops by the selection metric itself
    assert kwargs["freeze"] == w.FROZEN_LAYERS and kwargs["pretrained"] is True
    assert kwargs["project"] == str(tmp_path / "out") and kwargs["data"].endswith("data.yaml")


@pytest.mark.parametrize(
    ("start", "weights", "pretrained", "frozen"),
    [
        ("transfer", "yolov8n.pt", True, True),
        ("finetune", "yolov8n.pt", True, False),
        ("scratch", "yolov8n.yaml", False, False),
    ],
)
def test_start_picks_the_weights_and_what_is_frozen(w, fake, tmp_path, start, weights, pretrained, frozen):
    spec = make_spec(tmp_path, epochs=1)
    spec["start"] = start
    w.train(spec)
    model = FakeYOLO.instances[0]
    assert model.weights == weights and model.train_kwargs["pretrained"] is pretrained
    assert ("freeze" in model.train_kwargs) is frozen


def test_transfer_keeps_the_head_of_a_network_with_ten_layers_trainable(w, fake, tmp_path):
    """A YOLOv8 classifier has ten layers, its head the tenth: freezing ten would leave nothing to train."""
    FakeYOLO.layers = 10
    w.train(make_spec(tmp_path, epochs=1))
    assert FakeYOLO.instances[0].train_kwargs["freeze"] == 9


def test_patience_stops_by_the_selection_metric(w, fake, tmp_path, capsys):
    results = w.train(make_spec(tmp_path, epochs=5, patience=2))
    seen = events(capsys)
    assert [e["epoch"] for e in seen if e["event"] == "epoch"] == [
        1,
        2,
        3,
        4,
    ]  # best at 2, stops after 2 more
    assert results["epochs_run"] == 4 and results["stopped_early"] is True and results["best_epoch"] == 2
    assert any(e["event"] == "log" and "Early stopping" in e["message"] for e in seen)


def test_epochs_close_whichever_callback_comes_second(w, fake, tmp_path, capsys):
    FakeYOLO.saved_first = True
    results = w.train(make_spec(tmp_path, epochs=2))
    assert [e["epoch"] for e in events(capsys) if e["event"] == "epoch"] == [1, 2]
    assert results["best_epoch"] == 2


@pytest.mark.parametrize("task", ["instance", "keypoints"])
def test_instance_and_pose_report_their_own_scores(w, fake, tmp_path, capsys, task):
    FakeYOLO.task = task
    model = {"instance": "yolov8n-seg", "keypoints": "yolov8n-pose"}[task]
    results = w.train(make_spec(tmp_path, model=model, task=task, epochs=2))
    prefix = "mask" if task == "instance" else "kp"
    epoch = next(e for e in events(capsys) if e["event"] == "epoch")
    assert f"val_{prefix}_map50_95" in epoch and f"{prefix}_map50" in results["val"]
    assert f"{prefix}_map50" in results["val"]["ultralytics"]
    if task == "keypoints":  # the OKS of the keypoint mAP is recorded (#878)
        assert results["oks"] == {"sigmas": [0.07, 0.07], "area_factor": 0.53}
    else:
        assert "oks" not in results


VAL_BOX = [8.0, 8.0, 48.0, 28.0]  # the object of make_spec, [0.1, 0.2, 0.5, 0.5] of an 80 x 40 photo


def test_the_val_and_test_maps_are_the_coco_maps_of_the_best_weights(w, fake, tmp_path, capsys):
    spec = make_spec(tmp_path, epochs=2, resize="letterbox")
    spec["parts"]["test"] = spec["parts"]["val"][:1]
    FakeYOLO.answers = [
        fake_result([VAL_BOX], [0.9], [0]),
        fake_result([VAL_BOX], [0.8], [1]),
        fake_result([VAL_BOX], [0.9], [0]),
    ]
    results = w.train(spec)
    tester = FakeYOLO.instances[-1]
    assert tester.weights == str(tmp_path / "out" / "best.pt") and tester.val_kwargs is None
    assert [shape for shape, _ in tester.predicted] == [(40, 80, 3)] * 3
    kwargs = tester.predicted[0][1]
    assert kwargs["conf"] == 0.0 and kwargs["max_det"] == 100 and kwargs["retina_masks"] is True
    assert results["val"]["map50_95"] == 1.0 and results["val"]["ultralytics"]["map50_95"] == 0.5
    assert "suggested_threshold" in results["val"] and "confusion" in results["val"]
    assert results["test"]["map50_95"] == 1.0 and "suggested_threshold" not in results["test"]
    assert results["test"]["classes"] == CLASSES and "confusion" in results["test"]
    assert any(e["event"] == "progress" and e["phase"] == "evaluating" for e in events(capsys))


def test_evaluate_part_gives_the_numbers_of_the_detection_worker(w, fake, tmp_path):
    spec = make_spec(tmp_path, resize="letterbox")
    found = [
        ([VAL_BOX, [10.0, 9.0, 40.0, 30.0]], [0.9, 0.4], [0, 1]),
        ([[12.0, 10.0, 50.0, 30.0], [0.0, 0.0, 20.0, 20.0]], [0.7, 0.6], [1, 0]),
    ]
    FakeYOLO.answers = [fake_result(*answer) for answer in found]
    scores = w.evaluate_part(FakeYOLO("best.pt"), spec["parts"]["val"], spec, "cpu", None)
    expected = DetectionEvaluation(len(CLASSES), "detection")
    for (boxes, conf, labels), label in zip(found, (0, 1), strict=True):
        pred = {"boxes": np.array(boxes), "scores": np.array(conf), "labels": np.array(labels)}
        expected.add(pred, {"boxes": np.array([VAL_BOX]), "labels": np.array([label])})
    want = expected.result(CLASSES)
    assert 0 < scores["map50_95"] < 1
    assert scores["map50"] == pytest.approx(want["map50"], abs=1e-6)
    assert scores["map50_95"] == pytest.approx(want["map50_95"], abs=1e-6)
    assert scores["per_class"] == want["per_class"]
    assert scores["by_size"]["large"]["objects"] == 2  # a quarter of the 80 x 40 photo (#886)


@pytest.mark.parametrize("task", ["instance", "keypoints"])
def test_exact_masks_and_points_score_one(w, fake, tmp_path, task):
    spec = make_spec(tmp_path, task=task, resize="letterbox")
    answers = []
    for item in spec["parts"]["val"]:
        obj = item["objects"][0]
        if task == "instance":
            masks = [common.fill_rings(obj["polygons"], 80, 40)]
            answers.append(fake_result([VAL_BOX], [0.9], [obj["label"]], masks=masks))
        else:
            points = [[[p[0] * 80, p[1] * 40, 1.0] for p in obj["keypoints"]]]
            answers.append(fake_result([VAL_BOX], [0.9], [obj["label"]], keypoints=points))
    FakeYOLO.answers = answers
    scores = w.evaluate_part(FakeYOLO("best.pt"), spec["parts"]["val"], spec, "cpu", None)
    prefix = "mask" if task == "instance" else "kp"
    assert scores["map50_95"] == 1.0 and scores[f"{prefix}_map50_95"] == 1.0


def test_unsupported_options_are_reported_as_warnings(w, fake, tmp_path, capsys):
    spec = make_spec(tmp_path, epochs=1, scheduler="onecycle")
    spec["start"] = "finetune"
    spec["augmentations"] = [{"name": "blur", "params": {}}, {"name": "hflip", "params": {"p": 0.5}}]
    w.train(spec)
    codes = [(e["code"], e["params"]) for e in events(capsys) if e["event"] == "warning"]
    assert ("yolo_technique_unsupported", {"technique": "blur"}) in codes
    assert ("yolo_scheduler_unsupported", {"scheduler": "onecycle"}) in codes
    assert not any(code == "yolo_backbone_lr_ignored" for code, _ in codes)  # #666


def test_an_old_config_with_a_backbone_factor_is_warned(w, fake, tmp_path, capsys):
    spec = make_spec(tmp_path, epochs=1, backbone_lr_factor=0.1)
    spec["start"] = "finetune"
    w.train(spec)
    codes = [(e["code"], e["params"]) for e in events(capsys) if e["event"] == "warning"]
    assert ("yolo_backbone_lr_ignored", {}) in codes


def test_mixed_precision_follows_the_device(w, fake, tmp_path, capsys):
    w.train(make_spec(tmp_path, epochs=1, amp="on"))
    assert any(e["event"] == "warning" and e["code"] == "amp_needs_cuda" for e in events(capsys))
    assert FakeYOLO.instances[0].train_kwargs["amp"] is False  # on the CPU


def test_a_device_that_is_not_here_is_a_coded_failure(w, fake, tmp_path):
    spec = make_spec(tmp_path, epochs=1)
    spec["device"] = "cuda:5"
    with pytest.raises(run_failures.DeviceError):
        w.train(spec)


def test_out_of_memory_becomes_the_coded_failure(w, fake, tmp_path):
    FakeYOLO.failure = RuntimeError("CUDA out of memory. Tried to allocate 2 GiB")
    with pytest.raises(run_failures.OutOfMemory):
        w.train(make_spec(tmp_path, epochs=1))
    FakeYOLO.failure = ValueError("other")
    with pytest.raises(ValueError, match="other"):
        w.train(make_spec(tmp_path, epochs=1))
    assert not list(tmp_path.glob("yolo-data-*"))


def test_training_without_ultralytics_says_so(w, monkeypatch, tmp_path):
    monkeypatch.setattr(w, "YOLO", None)
    with pytest.raises(w.SpecError, match="not installed"):
        w.train(make_spec(tmp_path))


def test_a_training_that_ends_without_an_epoch_fails(w, fake, tmp_path):
    FakeYOLO.curve = []
    with pytest.raises(RuntimeError, match="without completing"):
        w.train(make_spec(tmp_path, epochs=2))


# -- resume ----------------------------------------


def test_resume_continues_after_the_checkpoint_and_keeps_the_best(w, fake, tmp_path, capsys):
    spec = make_spec(tmp_path, epochs=4)
    FakeYOLO.curve = [0.2, 0.5]
    w.train(spec)  # the first process ran two epochs, then stopped
    capsys.readouterr()
    FakeYOLO.curve = [0.2, 0.5, 0.4, 0.45]
    FakeYOLO.instances = []
    spec["resume"] = True
    results = w.train(spec)
    seen = events(capsys)
    assert [e for e in seen if e["event"] == "resumed"] == [{"event": "resumed", "epoch": 2}]
    assert [e["epoch"] for e in seen if e["event"] == "epoch"] == [3, 4]
    model = FakeYOLO.instances[0]
    assert model.train_kwargs == {"resume": True} and model.data_seen.endswith("data.yaml")
    assert Path(model.weights) == tmp_path / "out" / "yolo" / "weights" / "last.pt"
    assert results["best_epoch"] == 2 and results["epochs_run"] == 4  # the earlier best survives the restart


def test_a_worker_killed_before_its_epoch_counts_resumes_from_the_one_before(
    w, fake, tmp_path, capsys, monkeypatch
):
    """#4522: killed between the copy of epoch 3 (the best so far) and its state: nothing moved past 2."""
    spec = make_spec(tmp_path, epochs=4)
    FakeYOLO.curve = [0.2, 0.5, 0.9, 0.3]
    commits = iter([None, None, SystemExit(3)])
    alive = yolo_checkpoint.parent_watch.stop_if_orphan
    monkeypatch.setattr(yolo_checkpoint.parent_watch, "stop_if_orphan", lambda: _raise(next(commits)))
    with pytest.raises(SystemExit):
        w.train(spec)
    out = tmp_path / "out"
    assert torch.load(out / "best.pt", weights_only=False)["epoch"] == 1  # Ultralytics counts from 0
    capsys.readouterr()
    monkeypatch.setattr(yolo_checkpoint.parent_watch, "stop_if_orphan", alive)
    FakeYOLO.instances = []
    results = w.train({**spec, "resume": True})
    seen = events(capsys)
    assert [e for e in seen if e["event"] == "resumed"] == [{"event": "resumed", "epoch": 2}]
    assert [e["epoch"] for e in seen if e["event"] == "epoch"] == [3, 4]
    assert results["best_epoch"] == 3 and not list(out.glob("*.part"))


def _raise(error):
    """Raise ``error`` when there is one (a kill at that commit)."""
    if error is not None:
        raise error


def test_a_resume_after_early_stopping_trains_no_more_epochs(w, fake, tmp_path, capsys):
    """#4309: cut between the early stopping and results.json, the resume goes straight to the results."""
    spec = make_spec(tmp_path, epochs=6, patience=2)
    FakeYOLO.curve = [0.2, 0.5, 0.4, 0.3]
    w.train(spec)  # best at 2, stopped early after epoch 4
    capsys.readouterr()
    FakeYOLO.curve = [0.2, 0.5, 0.4, 0.3, 0.9, 0.9]
    FakeYOLO.instances = []
    results = w.train({**spec, "resume": True})
    seen = events(capsys)
    assert not [e for e in seen if e["event"] == "epoch"]
    assert FakeYOLO.instances[0].train_kwargs is None
    assert results["best_epoch"] == 2 and results["epochs_run"] == 4 and results["stopped_early"] is True


def test_resume_needs_a_checkpoint_of_the_same_run(w, fake, tmp_path):
    spec = make_spec(tmp_path, epochs=4)
    spec["resume"] = True
    with pytest.raises(run_failures.CodedFailure) as none:
        w.train(spec)
    assert none.value.code == "resume_no_checkpoint"
    FakeYOLO.curve = [0.2]
    spec["resume"] = False
    w.train(spec)
    spec["resume"], spec["digest"] = True, "another"
    with pytest.raises(run_failures.CodedFailure) as changed:
        w.train(spec)
    assert changed.value.code == "resume_config_changed"


# -- main ----------------------------------------


def test_main_reports_done_or_a_coded_error(w, fake, tmp_path, capsys):
    spec = make_spec(tmp_path, epochs=1)
    file = tmp_path / "spec.json"
    file.write_text(json.dumps(spec))
    assert w.main(["yolo.py", str(file)]) == 0
    assert events(capsys)[-1]["event"] == "done"
    file.write_text(json.dumps({**spec, "device": "cuda:9"}))
    assert w.main(["yolo.py", str(file)]) == 1
    error = next(e for e in events(capsys) if e["event"] == "error")
    assert error["code"] == "device_unavailable"


def test_accumulate_becomes_the_nominal_batch_of_ultralytics(w, fake, tmp_path, capsys):
    """#319: 1 keeps Ultralytics' own nominal batch (64); above 1 it steps every `accumulate` batches."""
    assert w.accumulation(8, 1) == (None, 64)
    assert w.accumulation(48, 1) == (None, 48)
    assert w.accumulation(4, 3) == (12, 12)
    w.train(make_spec(tmp_path, batch_size=4))
    assert "nbs" not in FakeYOLO.instances[0].train_kwargs
    FakeYOLO.instances.clear()
    w.train(make_spec(tmp_path / "acc", batch_size=4, accumulate=3))
    assert FakeYOLO.instances[0].train_kwargs["nbs"] == 12
    setups = [json.loads(line) for line in capsys.readouterr().out.splitlines() if '"setup"' in line]
    assert any(s.get("effective_batch") == 12 and s.get("accumulate") == 3 for s in setups)


def test_deterministic_is_ultralytics_own_option_and_is_recorded(w, fake, tmp_path, capsys):
    """#327: Ultralytics trains deterministically by default; the option maps to its `deterministic`."""
    assert get_model("yolov8n").param("deterministic").default is True
    w.train(make_spec(tmp_path, deterministic=False))
    assert FakeYOLO.instances[0].train_kwargs["deterministic"] is False
    setups = [json.loads(line) for line in capsys.readouterr().out.splitlines() if '"setup"' in line]
    record = next(s["reproducibility"] for s in setups if "reproducibility" in s)
    assert record["deterministic"] is False and record["seed"] == make_spec(tmp_path)["seed"]


# -- export (#326) ----------------------------------------


class ExportYOLO:
    """A fake ``YOLO`` whose ``export`` writes a file next to the weights, like Ultralytics."""

    calls: list = []

    def __init__(self, weights):
        self.weights = Path(weights)

    def export(self, **args):
        ExportYOLO.calls.append((self.weights, args))
        made = self.weights.with_suffix(".onnx" if args["format"] == "onnx" else ".torchscript")
        made.write_bytes(b"exported")
        return str(made)


def test_export_args_follow_the_format(w):
    onnx = w.export_args("onnx", 320, 17)
    assert onnx == {
        "format": "onnx",
        "imgsz": 320,
        "device": "cpu",
        "batch": 1,
        "opset": 17,
        "simplify": False,
        "dynamic": False,
    }
    assert w.export_args("torchscript", 640, 17) == {
        "format": "torchscript",
        "imgsz": 640,
        "device": "cpu",
        "batch": 1,
    }
    with pytest.raises(w.SpecError, match="Unknown export format"):
        w.export_args("tflite", 640, 17)


def test_export_weights_uses_ultralytics_on_a_copy_and_moves_the_file(w, monkeypatch, tmp_path):
    monkeypatch.setattr(w, "YOLO", ExportYOLO)
    ExportYOLO.calls = []
    checkpoint = tmp_path / "m1" / "best.pt"
    checkpoint.parent.mkdir()
    torch.save({"train_args": {"imgsz": 320}}, checkpoint)
    output = tmp_path / "m1" / "model.part"
    info = w.export_weights(checkpoint, "onnx", 320, 17, output)
    assert output.read_bytes() == b"exported"
    assert sorted(p.name for p in checkpoint.parent.iterdir()) == ["best.pt", "model.part"]  # nothing else
    weights, args = ExportYOLO.calls[0]
    assert weights.parent != checkpoint.parent and args["format"] == "onnx" and args["imgsz"] == 320
    assert info == {
        "inputs": {"images": ["1", "3", "320", "320"]},
        "outputs": ["ultralytics"],
        "opset": 17,
        "exporter": "ultralytics",
    }
    assert w.export_weights(checkpoint, "torchscript", 320, 17, output)["opset"] is None


class RunsCode:
    """Creates a file when unpickled: Ultralytics would run it while reading the weights (#1658)."""

    def __init__(self, path):
        self.path = path

    def __reduce__(self):
        return (open, (str(self.path), "w"))


def test_export_refuses_weights_that_run_code_before_ultralytics_reads_them(w, monkeypatch, tmp_path):
    monkeypatch.setattr(w, "YOLO", ExportYOLO)
    ExportYOLO.calls = []
    checkpoint = tmp_path / "best.pt"
    torch.save({"train_args": {}, "x": RunsCode(tmp_path / "ran.txt")}, checkpoint)
    with pytest.raises(ValueError, match="not allowed"):
        w.export_weights(checkpoint, "onnx", 320, 17, tmp_path / "model.part")
    assert ExportYOLO.calls == [] and not (tmp_path / "ran.txt").exists()


def test_export_without_ultralytics_says_so(w, monkeypatch, tmp_path):
    monkeypatch.setattr(w, "YOLO", None)
    with pytest.raises(w.SpecError, match="not installed"):
        w.export_weights(tmp_path / "best.pt", "onnx", 640, 17, tmp_path / "model.part")


# -- the check of an exported ONNX file (#1764) ----------------------------------------


class CheckYOLO:
    """Stands in for ``ultralytics.YOLO`` in the ONNX check: the weights and the file answer their own."""

    answers: dict = {}
    loaded: list = []

    def __init__(self, weights):
        self.weights = weights
        CheckYOLO.loaded.append(Path(weights).suffix)

    def predict(self, source, **kwargs):
        assert source.dtype == np.uint8 and source.shape[2] == 3 and kwargs["device"] == "cpu"
        found = CheckYOLO.answers[Path(self.weights).suffix]
        return [SimpleNamespace(**vars(found), speed={"inference": 3.0})]


def check_setup(w, monkeypatch, tmp_path, weights, onnx):
    monkeypatch.setattr(w, "YOLO", CheckYOLO)
    monkeypatch.setattr(w.onnx_check, "onnxruntime", object())
    CheckYOLO.answers, CheckYOLO.loaded = {".pt": weights, ".onnx": onnx}, []
    checkpoint = tmp_path / "best.pt"
    torch.save({"train_args": {}}, checkpoint)
    return checkpoint


def test_check_answers_by_task(w):
    probs = SimpleNamespace(probs=SimpleNamespace(data=torch.tensor([0.2, 0.8])))
    assert w.check_answers(probs, "classification")["logits"].tolist() == pytest.approx([0.2, 0.8])
    points = [[[1.0, 2.0, 0.9], [3.0, 4.0, 0.5]]]
    found = w.check_answers(fake_result([[0, 0, 4, 4]], [0.9], [1], keypoints=points), "keypoints")
    assert sorted(found) == ["boxes", "keypoints", "keypoints_scores", "labels", "scores"]
    assert found["keypoints"].shape == (1, 2, 2) and found["keypoints_scores"][0].tolist() == pytest.approx(
        [0.9, 0.5]
    )
    assert "keypoints" not in w.check_answers(fake_result([[0, 0, 4, 4]], [0.9], [1]), "detection")


def test_an_ultralytics_onnx_file_is_checked_against_pytorch_and_timed(w, monkeypatch, tmp_path):
    same = fake_result([[10, 10, 50, 50]], [0.8], [0])
    near = fake_result([[10.01, 10, 50, 50]], [0.801], [0])
    checkpoint = check_setup(w, monkeypatch, tmp_path, same, near)
    checked = w.check_onnx(checkpoint, tmp_path / "model.onnx", "detection", None, 64)
    assert checked["onnx_check"]["passed"] is True and checked["onnx_check"]["task"] == "detection"
    assert checked["onnx_ms"] == 3.0
    assert CheckYOLO.loaded == [".pt", ".onnx"]


def test_an_ultralytics_torchscript_file_is_checked_and_timed_under_its_own_keys(w, monkeypatch, tmp_path):
    same = fake_result([[10, 10, 50, 50]], [0.8], [0])
    checkpoint = check_setup(w, monkeypatch, tmp_path, same, same)
    CheckYOLO.answers[".torchscript"] = same
    monkeypatch.setattr(w.onnx_check, "onnxruntime", None)  # TorchScript needs no onnxruntime
    checked = w.check_onnx(checkpoint, tmp_path / "model.torchscript", "detection", None, 64, "torchscript")
    assert checked["torchscript_check"]["passed"] is True and checked["torchscript_ms"] == 3.0
    assert "onnx_check" not in checked and CheckYOLO.loaded == [".pt", ".torchscript"]


def test_an_ultralytics_onnx_file_that_answers_otherwise_fails_the_check(w, monkeypatch, tmp_path):
    checkpoint = check_setup(
        w, monkeypatch, tmp_path, fake_result([[10, 10, 50, 50]], [0.8], [0]), fake_result()
    )
    checked = w.check_onnx(checkpoint, tmp_path / "model.onnx", "detection", None, 64)
    assert (
        checked["onnx_check"]["passed"] is False and checked["onnx_check"]["max_diff"] is None
    )  # another count


def test_the_onnx_check_that_cannot_run_says_why_and_the_file_stands(w, monkeypatch, tmp_path):
    checkpoint = check_setup(w, monkeypatch, tmp_path, fake_result(), fake_result())
    monkeypatch.setattr(w.onnx_check, "onnxruntime", None)
    checked = w.check_onnx(checkpoint, tmp_path / "model.onnx", "detection", None, 64)
    assert checked == {
        "onnx_check": {"passed": None, "error": "onnxruntime is not installed in the training environment."}
    }
    monkeypatch.setattr(w, "YOLO", None)
    assert (
        "ultralytics is not installed"
        in w.check_onnx(checkpoint, tmp_path / "m.onnx", "detection", None, 64)["onnx_check"]["error"]
    )
