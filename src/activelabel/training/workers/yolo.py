"""Ultralytics YOLO worker (detection, instance and pose, classification): ``python yolo.py spec.json``.

Standalone, like the other workers: it runs in the training environment (which has no ActiveLabel) and talks
to the runner with the same events (``log``, ``warning``, ``setup``, ``progress``, ``resumed``, ``epoch``,
``done``, ``error``) and the same files in ``output_dir`` (``best.pt``, ``last.pt``, ``results.json``). It
needs the ``ultralytics`` package, whose license (AGPL-3.0) the person accepts before it is installed
(``training/environment/licences.py``).

The spec's images become an Ultralytics dataset in a temporary folder (images linked or copied, one label
file per image, ``data.yaml``; for classification one folder per class in each part), the model is trained by
Ultralytics' own trainer, and callbacks turn its epochs into ``epoch`` events:

- **Resize policy**: ``letterbox`` is what Ultralytics does itself; ``stretch`` and ``center_crop`` photos are
  fitted to the square input first (``yolo_data.py``), labels included, like the other workers.
- **Augmentation**: the resolved techniques become Ultralytics' hyperparameters (:func:`augmentation_args`);
  mosaic is the model's own ``mosaic`` and ``close_mosaic`` options. A technique Ultralytics cannot apply
  (blur, grayscale) is reported in a ``warning``.
- **Selection**: the best epoch is the one with the best selection metric, not Ultralytics' own fitness, so
  ``best.pt`` is a copy of ``last.pt`` taken at that epoch; patience and early stopping follow the same
  metric. A tie of that metric goes to the epoch with the lower validation box loss (Ultralytics' ``1 - CIoU``
  of the boxes it assigns to the true ones: the overlap the other workers' tie-breaker measures, #4239).
- **Evaluation**: the ``epoch`` events carry Ultralytics' own validation numbers; once trained, the best
  weights are scored again on the validation and test parts by the detection worker's COCO evaluation
  (``yolo_eval.py``), so the mAP in ``results.json`` compares with the other workers'.
- **Classification**: the scores are those of the classification worker (``classification_eval.py``:
  accuracy, macro F1, per class and the confusion matrix ``[true][predicted]``), computed from Ultralytics'
  confusion matrix.
- **Resume**: ``last.pt`` is Ultralytics' checkpoint (optimizer, EMA, schedule); ``yolo_state.json`` keeps the
  best epoch and the run's ``digest``.
- **Export**: Ultralytics' own exporter writes the ONNX or TorchScript file; an ONNX file is then checked
  against the PyTorch weights on a validation image and timed (:func:`check_onnx`).
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch

# Ultralytics keeps its settings and the weights it downloads in a user folder: use the run's temporary one
os.environ.setdefault("YOLO_CONFIG_DIR", str(Path(os.environ.get("TMPDIR") or Path.cwd()) / "yolo-config"))

try:
    from ultralytics import YOLO, settings
except ImportError:  # the license was not accepted, or the package is missing: reported in train()
    YOLO = None
    settings = None

try:
    from activelabel.training.workers import metric_ci, options, parent_watch
    from activelabel.training.workers.coco_metrics import oks_convention
    from activelabel.training.workers.common import SpecError, emit, read_spec, report_step, run
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import metric_ci  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    from coco_metrics import oks_convention  # type: ignore[no-redef]
    from common import SpecError, emit, read_spec, report_step, run  # type: ignore[no-redef]

try:
    from activelabel.training.workers import onnx_check, run_failures, safe_load, scheduling
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import onnx_check  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]
    import safe_load  # type: ignore[no-redef]
    import scheduling  # type: ignore[no-redef]

try:
    from activelabel.training.workers.yolo_data import prepare_dataset
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from yolo_data import prepare_dataset  # type: ignore[no-redef]

try:
    from activelabel.training.workers.yolo_eval import (
        device_arg,
        epoch_scores,
        evaluate_part,
        score_numbers,
        scores_of,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from yolo_eval import device_arg, epoch_scores, evaluate_part, score_numbers, scores_of  # type: ignore[no-redef]

METRICS = ("map50_95", "map50", "accuracy", "macro_f1")
TASKS = ("detection", "instance", "keypoints", "classification")
#: Selection metrics of each task.
TASK_METRICS = {
    "classification": ("accuracy", "macro_f1"),
    "instance": ("mask_map50_95", "mask_map50", "map50_95", "map50"),  # the masks' own mAP first
    "keypoints": ("kp_map50_95", "kp_map50", "map50_95", "map50"),  # the points' own mAP first (#1773)
}
STATE_FILE = "yolo_state.json"
#: Timed Ultralytics runs of an exported ONNX file (after one warm-up run).
CHECK_RUNS = 5
#: Confidence of the detections the ONNX check compares: low, so even a young model has some to compare
#: (the evaluation's own minimum).
CHECK_CONF = 0.05
RUN_NAME = "yolo"
#: Ultralytics optimizer names of the ``optimizer`` option.
OPTIMIZERS = {"sgd": "SGD", "adam": "Adam", "adamw": "AdamW"}
#: Backbone layers kept frozen when only the head trains (``start`` = ``transfer``).
FROZEN_LAYERS = 10
FINAL_LR_FRACTION = 0.01  # Ultralytics' default ``lrf``
#: Ultralytics' nominal batch (``nbs``): it adds up the gradients of batches until about this many images.
NOMINAL_BATCH = 64
UNSUPPORTED_TECHNIQUES = ("blur", "grayscale", "trivialaugment", "mixup", "cutmix")
#: Techniques Ultralytics' classification pipeline does not apply (it has no rotation or zoom out).
UNSUPPORTED_CLASSIFY = ("rotation",)
EXPORT_FORMATS = ("onnx", "torchscript")  # Ultralytics' names of the export formats ActiveLabel offers
Scores = dict[str, Any]


# ---------------------------------------------------------------------------
# Pure helpers (no ultralytics)


def load_spec(path: str | Path) -> dict[str, Any]:
    """Read and check ``spec.json``.

    Args:
        path: Path of the spec file.

    Returns:
        The spec as a dict.

    Raises:
        SpecError: missing keys, an unsupported task, family, start or metric, or no images.
    """
    spec = read_spec(path)
    if spec["task"] not in TASKS:
        raise SpecError(f"This worker trains {', '.join(TASKS)}, not {spec['task']}.")
    if spec["family"] != "ultralytics":
        raise SpecError(f"This worker trains Ultralytics models, not {spec['family']}.")
    allowed = TASK_METRICS.get(spec["task"], ("map50_95", "map50"))
    if spec["metric"] not in allowed:
        raise SpecError(f"The selection metric must be one of: {', '.join(allowed)}.")
    if spec["task"] == "keypoints" and int(spec.get("num_keypoints") or 0) < 1:
        raise SpecError("The labels have no keypoints.")
    return dict(spec)


def weights_name(model_id: str, start: str) -> str:
    """The file Ultralytics loads for a model: pretrained weights, or the architecture for ``scratch``.

    Args:
        model_id: catalog id (``yolov8n``, ``yolo11s-seg``...).
        start: ``transfer``, ``finetune`` or ``scratch``.

    Returns:
        ``<id>.pt`` (downloaded by Ultralytics) or ``<id>.yaml`` (random weights).
    """
    return f"{model_id}.{'yaml' if start == 'scratch' else 'pt'}"


def schedule_args(scheduler: str) -> tuple[dict[str, Any], str | None]:
    """The Ultralytics learning rate options of a ``scheduler`` choice.

    Args:
        scheduler: ``none``, ``cosine``, ``step``, ``onecycle`` or ``plateau``.

    Returns:
        ``(options, unsupported)``: ``cos_lr`` and ``lrf``, and the scheduler's name when Ultralytics cannot
        do it (it then falls back to its linear decay), else ``None``.
    """
    if scheduler == "none":
        return {"cos_lr": False, "lrf": 1.0}, None
    if scheduler == "cosine":
        return {"cos_lr": True, "lrf": FINAL_LR_FRACTION}, None
    return {"cos_lr": False, "lrf": FINAL_LR_FRACTION}, scheduler


def augmentation_args(
    techniques: list[dict[str, Any]], mosaic: bool, task: str, num_keypoints: int
) -> tuple[dict[str, Any], list[int] | None, list[str]]:
    """Ultralytics' augmentation hyperparameters for the resolved techniques (everything else is off).

    Args:
        techniques: the resolved entries ``{"name", "params"}`` of the spec.
        mosaic: the model's ``mosaic`` option (four images in one).
        task: ``detection``, ``instance``, ``keypoints`` or ``classification``.
        num_keypoints: points per object (pose).

    Returns:
        ``(args, flip_idx, unsupported)``: the ``train`` arguments, the left/right point permutation for the
        horizontal flip of a pose (``None`` for other tasks) and the names of techniques Ultralytics cannot
        apply. A color change keeps its hue, saturation and brightness (Ultralytics has no contrast jitter).
        Ultralytics' own classification extras (RandAugment, random erasing) are off unless chosen.
    """
    args: dict[str, Any] = {
        "hsv_h": 0.0,
        "hsv_s": 0.0,
        "hsv_v": 0.0,
        "degrees": 0.0,
        "translate": 0.0,
        "scale": 0.0,
        "shear": 0.0,
        "perspective": 0.0,
        "flipud": 0.0,
        "fliplr": 0.0,
        "mixup": 0.0,
        "copy_paste": 0.0,
        "mosaic": 1.0 if mosaic else 0.0,
        "auto_augment": None,
        "erasing": 0.0,
    }
    flip_idx = list(range(num_keypoints)) if task == "keypoints" else None
    unsupported: list[str] = []
    for entry in techniques:
        name, params = entry["name"], entry.get("params") or {}
        if name == "hflip":
            args["fliplr"] = float(params.get("p", 0.5))
            if flip_idx is not None:
                for a, b in params.get("flip_pairs") or []:
                    flip_idx[a], flip_idx[b] = b, a
        elif name == "vflip":
            args["flipud"] = float(params.get("p", 0.5))
        elif name == "rotation" and task != "classification":
            args["degrees"] = float(params.get("degrees", 0.0))
        elif name == "scale_jitter":
            low, high = float(params.get("scale_min", 1.0)), float(params.get("scale_max", 1.0))
            args["scale"] = (low, high) if (low, high) != (1.0, 1.0) else 0.0  # absolute zoom range
        elif name == "translate":
            args["translate"] = float(params.get("fraction", 0.0))
        elif name == "color_jitter":
            args["hsv_h"] = float(params.get("hue", 0.0))
            args["hsv_s"] = float(params.get("saturation", 0.0))
            args["hsv_v"] = float(params.get("brightness", 0.0))
        elif name == "random_resized_crop":
            args["scale"] = 1.0 - float(params.get("scale_min", 1.0))  # crop area in [1 - scale, 1]
        elif name == "randaugment":
            args["auto_augment"] = "randaugment"
        elif name == "random_erasing":
            args["erasing"] = float(params.get("p", 0.25))
        elif name in UNSUPPORTED_TECHNIQUES or (task == "classification" and name in UNSUPPORTED_CLASSIFY):
            unsupported.append(name)
    return args, flip_idx, unsupported


# ---------------------------------------------------------------------------
# The evaluation of the best weights (the same COCO AP as the detection worker)


# ---------------------------------------------------------------------------
# The dataset


# ---------------------------------------------------------------------------
# Training


def train_args(
    spec: dict[str, Any], device: str, use_amp: bool, data: Path, out: Path, augmentation: dict[str, Any]
) -> dict[str, Any]:
    """The keyword arguments of ``YOLO.train`` for a spec.

    Args:
        spec: the job spec.
        device: torch device name (``cpu``, ``mps``, ``cuda`` or ``cuda:N``).
        use_amp: whether mixed precision is on.
        data: path of ``data.yaml``.
        out: the run's output folder (Ultralytics works in ``out/yolo``).
        augmentation: the arguments of :func:`augmentation_args`.

    Returns:
        The arguments (``nbs`` only when ``accumulate`` is above 1: :func:`accumulation`). Patience is left
        off here: the worker stops by the selection metric itself.
    """
    p = spec["params"]
    scheduler, _ = schedule_args(str(p["scheduler"]))
    args = {
        "data": str(data),
        "epochs": int(p["epochs"]),
        "imgsz": int(p["image_size"]),
        "batch": int(p["batch_size"]),
        "device": device_arg(device),
        "workers": 4 if device.startswith("cuda") else 0,
        "optimizer": OPTIMIZERS[str(p["optimizer"])],
        "lr0": float(p["lr"]),
        "weight_decay": float(p["weight_decay"]),
        "warmup_epochs": float(p["warmup_epochs"]),
        "close_mosaic": int(p["close_mosaic"]),
        "patience": 0,
        "seed": int(spec.get("seed", p["seed"])),
        "deterministic": bool(p.get("deterministic", True)),
        "amp": use_amp,
        "pretrained": spec["start"] != "scratch",
        "project": str(out),
        "name": RUN_NAME,
        "exist_ok": True,
        "plots": False,
        "verbose": False,
        "val": True,
        "save": True,
        **scheduler,
        **augmentation,
    }
    if spec["start"] == "transfer":
        args["freeze"] = FROZEN_LAYERS
    nominal, _ = accumulation(int(p["batch_size"]), int(p.get("accumulate", 1)))
    if nominal is not None:
        args["nbs"] = nominal
    return args


def accumulation(batch: int, accumulate: int) -> tuple[int | None, int]:
    """Ultralytics' nominal batch for the ``accumulate`` option (#319), and the effective batch it gives.

    Ultralytics accumulates by itself: it steps the optimizer every ``round(nbs / batch)`` batches. With
    ``accumulate`` 1 its own nominal batch (:data:`NOMINAL_BATCH`) stays; above 1 the nominal batch becomes
    ``batch * accumulate``, so it steps every ``accumulate`` batches like the other workers.

    Args:
        batch: images per batch.
        accumulate: the run's ``accumulate`` option.

    Returns:
        ``(nbs, effective batch)``: ``nbs`` is ``None`` when Ultralytics keeps its own.
    """
    if accumulate > 1:
        return batch * accumulate, batch * accumulate
    return None, batch * max(round(NOMINAL_BATCH / batch), 1)


def read_state(out: Path) -> dict[str, Any]:
    """The state a resumed training needs, written every epoch.

    Args:
        out: the run's output folder.

    Returns:
        ``epoch``, ``digest`` and ``best`` (``{"epoch", "scores"}`` or empty); empty without a state file.
    """
    path = out / STATE_FILE
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def box_loss_tie(metrics: dict[str, Any] | None) -> float | None:
    """The tie-breaker of a YOLO epoch: its validation box loss turned around, higher being better (#4239).

    Args:
        metrics: Ultralytics' ``trainer.metrics`` after the validation (``val/box_loss`` among them).

    Returns:
        Minus the box loss, rounded so that float noise never decides; None without one.
    """
    value = (metrics or {}).get("val/box_loss")
    return None if value is None else round(-float(value), 5)


class EpochRecorder:
    """Turns Ultralytics' epochs into ``epoch`` events, ``last.pt``, ``best.pt`` and the resume state.

    One epoch is finished when Ultralytics has both validated it and saved its checkpoint; the two callbacks
    can come in either order, so the epoch is closed by whichever comes second.

    Attributes:
        best: ``{"epoch", "scores", "tie"}`` of the best epoch so far (empty before the first).
        ran: epochs finished, counting those of the interrupted training when resumed.
    """

    def __init__(self, spec: dict[str, Any], out: Path, state: dict[str, Any] | None = None) -> None:
        """Start recording; a resumed training gives the state it left.

        Args:
            spec: the job spec.
            out: the run's output folder.
            state: the content of ``yolo_state.json`` of the interrupted training, if resuming.
        """
        self.spec = spec
        self.out = out
        self.metric = str(spec["metric"])
        self.patience = int(spec["params"]["patience"])
        self.best: dict[str, Any] = dict((state or {}).get("best") or {})
        self.ran = int((state or {}).get("epoch") or 0)
        self.steps_done = 0
        self._started = time.monotonic()
        self._scores: Scores | None = None
        self._row: dict[str, Any] = {}
        self._saved = False

    def finished(self) -> bool:
        """Whether the training had already ended: early stopping reached, or every epoch run (#4309).

        A training cut after its last epoch but before ``results.json`` resumes straight to the results.

        Returns:
            True when no epoch is left to train.
        """
        if self.ran >= int(self.spec["params"]["epochs"]):
            return True
        return bool(self.patience and self.best and self.ran - int(self.best["epoch"]) >= self.patience)

    def on_train_epoch_start(self, trainer: Any) -> None:
        """Ultralytics callback: a new epoch begins.

        Args:
            trainer: the Ultralytics trainer.
        """
        self.steps_done = 0
        self._started = time.monotonic()
        self._scores, self._saved = None, False

    def on_train_batch_end(self, trainer: Any) -> None:
        """Ultralytics callback: a training batch is done.

        Args:
            trainer: the Ultralytics trainer.
        """
        self.steps_done += 1
        report_step(trainer.epoch + 1, trainer.epochs, self.steps_done, len(trainer.train_loader))

    def on_fit_epoch_end(self, trainer: Any) -> None:
        """Ultralytics callback: the epoch was trained and validated.

        Args:
            trainer: the Ultralytics trainer.
        """
        validator = trainer.validator
        self._scores = scores_of(
            validator.metrics,
            self.spec["classes"],
            self.spec["task"],
            getattr(validator, "confusion_matrix", None),
        )
        losses = trainer.label_loss_items(trainer.tloss)
        rates = list(getattr(trainer, "lr", {}).values())
        self._row = {
            "train_loss": float(sum(float(v) for v in losses.values())),
            "lr": float(rates[0]) if rates else None,
            "tie": box_loss_tie(getattr(trainer, "metrics", None)),
        }
        self._close(trainer)

    def on_model_save(self, trainer: Any) -> None:
        """Ultralytics callback: ``last.pt`` of the epoch was written.

        Args:
            trainer: the Ultralytics trainer.
        """
        self._saved = True
        self._close(trainer)

    def _close(self, trainer: Any) -> None:
        """Finish the epoch once it is validated and saved: checkpoints, state and the ``epoch`` event.

        Args:
            trainer: the Ultralytics trainer (``last`` is its checkpoint, ``stop`` ends the training).
        """
        if self._scores is None or not self._saved:
            return
        scores, epoch = self._scores, trainer.epoch + 1
        self._scores, self._saved = None, False
        tie = self._row.get("tie")
        improved = scheduling.keeps(
            scores[self.metric],
            (self.best or {}).get("scores", {}).get(self.metric),
            False,
            self.spec["params"],
            (tie, (self.best or {}).get("tie")),
        )
        shutil.copy2(trainer.last, self.out / "last.pt")
        if improved:
            self.best = {"epoch": epoch, "scores": scores, "tie": tie}
            shutil.copy2(trainer.last, self.out / "best.pt")
        self.ran = epoch
        (self.out / STATE_FILE).write_text(
            json.dumps({"epoch": epoch, "digest": str(self.spec.get("digest") or ""), "best": self.best}),
            encoding="utf-8",
        )
        emit(
            "epoch",
            epoch=epoch,
            checkpoint=True,
            epochs=int(self.spec["params"]["epochs"]),
            train_loss=self._row.get("train_loss"),
            **epoch_scores(scores),
            lr=self._row.get("lr"),
            seconds=round(time.monotonic() - self._started, 2),
            best=improved,
        )
        if self.patience and epoch - self.best["epoch"] >= self.patience:
            emit("log", message=f"Early stopping: no improvement for {self.patience} epoch(s).")
            trainer.stop = True


def warn_unsupported(spec: dict[str, Any], techniques: list[str]) -> None:
    """Tell the runner about options Ultralytics cannot follow exactly.

    Args:
        spec: the job spec (``params`` and ``start``).
        techniques: names of the augmentation techniques Ultralytics cannot apply.
    """
    p = spec["params"]
    for name in techniques:
        emit(
            "warning",
            message=f"Ultralytics cannot apply the '{name}' augmentation: it is left out.",
            code="yolo_technique_unsupported",
            params={"technique": name},
        )
    _, unsupported = schedule_args(str(p["scheduler"]))
    if unsupported:
        emit(
            "warning",
            message=f"Ultralytics has no '{unsupported}' schedule: its linear decay is used instead.",
            code="yolo_scheduler_unsupported",
            params={"scheduler": unsupported},
        )
    if spec["start"] == "finetune" and float(p.get("backbone_lr_factor", 1.0)) != 1.0:  # old configs only
        emit(
            "warning",
            message="Ultralytics trains the whole network at one learning rate: the backbone factor "
            "is ignored.",
            code="yolo_backbone_lr_ignored",
            params={},
        )


def resume_checkpoint(out: Path, digest: str, data: Path) -> Path:
    """Put the interrupted training's checkpoint where Ultralytics resumes from, pointing at the new dataset.

    Args:
        out: the run's output folder (``last.pt`` and ``yolo_state.json``).
        digest: the ``digest`` of the spec (what defines the training).
        data: the ``data.yaml`` rebuilt for this process (the old temporary dataset is gone).

    Returns:
        The path of the checkpoint to resume (``out/yolo/weights/last.pt``).

    Raises:
        run_failures.CodedFailure: no checkpoint (``resume_no_checkpoint``), or the training changed since it
            stopped (``resume_config_changed``).
        ValueError: the checkpoint names code that is not allowed (see :mod:`safe_load`).
    """
    last = out / "last.pt"
    state = read_state(out)
    if not last.exists() or not state:
        raise run_failures.CodedFailure("This run has no checkpoint to resume from.", "resume_no_checkpoint")
    if state.get("digest") != digest:
        raise run_failures.CodedFailure(
            "The configuration or the data of this run changed since it stopped: start a new run.",
            "resume_config_changed",
        )
    # never weights_only=False (#1658); Ultralytics reads the copy by itself, with only allowed names in it
    checkpoint = safe_load.load_checkpoint(last)
    checkpoint["train_args"]["data"] = str(data)
    checkpoint["train_args"]["project"] = str(out)
    target = out / RUN_NAME / "weights" / "last.pt"
    target.parent.mkdir(parents=True, exist_ok=True)
    torch.save(checkpoint, target)
    return target


def _setup(spec: dict[str, Any]) -> tuple[str, bool]:
    """The device and mixed precision of the run, reported in the ``setup`` event.

    Args:
        spec: The checked job spec.

    Returns:
        The torch device and whether mixed precision is on.

    Raises:
        run_failures.DeviceError: The device the run asked for is not available.
    """
    p = spec["params"]
    if settings is not None:
        settings.update({"sync": False})  # no telemetry
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    emit("log", message=f"Device: {device}.")
    use_amp, amp_note = scheduling.amp_enabled(str(p["amp"]), device)
    if amp_note:
        emit("warning", message=amp_note, code="amp_needs_cuda", params={})
    accumulate = int(p.get("accumulate", 1))
    _, effective = accumulation(int(p["batch_size"]), accumulate)
    emit(
        "setup",
        device=device,
        amp=use_amp,
        batch_size=int(p["batch_size"]),
        accumulate=accumulate,
        effective_batch=effective,
        reproducibility=options.reproducibility(
            int(spec.get("seed", p["seed"])), bool(p.get("deterministic", True))
        ),
    )
    return device, use_amp


def frozen_layers(layers: int) -> int:
    """The layers kept frozen when only the head trains: :data:`FROZEN_LAYERS`, short of the head.

    The head is the last layer. A YOLOv8 classifier has ten layers, so freezing ten would leave nothing to
    train (Ultralytics then refuses to start).

    Args:
        layers: The number of layers of the network (``len(model.model.model)``).

    Returns:
        How many of the first layers to freeze.
    """
    return max(0, min(FROZEN_LAYERS, layers - 1))


def _fit(spec: dict[str, Any], out: Path, recorder: EpochRecorder, args: dict[str, Any], data: Path) -> None:
    """Train the model (or resume it) with Ultralytics' trainer, its epochs reported by ``recorder``.

    Args:
        spec: The checked job spec.
        out: The output folder.
        recorder: The callbacks that turn Ultralytics' epochs into events and keep the best one.
        args: Ultralytics' training arguments.
        data: The ``data.yaml`` (or the folder of a classification dataset).

    Raises:
        run_failures.CodedFailure: Nothing to resume from, or the training changed since it stopped.
        run_failures.OutOfMemory: The GPU ran out of memory.
    """
    p = spec["params"]
    if spec.get("resume"):
        model = YOLO(str(resume_checkpoint(out, str(spec.get("digest") or ""), data)))
        args = {"resume": True}
        emit("resumed", epoch=recorder.ran)
        emit("log", message=f"Resumed after epoch {recorder.ran} of {int(p['epochs'])}.")
        if recorder.finished():
            return
    else:
        model = YOLO(weights_name(spec["model"], spec["start"]))
        if "freeze" in args:
            args = {**args, "freeze": frozen_layers(len(model.model.model))}
    for name in ("on_train_epoch_start", "on_train_batch_end", "on_fit_epoch_end", "on_model_save"):
        model.add_callback(name, getattr(recorder, name))
    try:
        model.train(**args)
    except Exception as exc:
        if run_failures.is_out_of_memory(exc):
            raise run_failures.OutOfMemory(
                "The GPU ran out of memory: lower the batch size or the image size, or train on the CPU."
            ) from None
        raise


def _results(
    spec: dict[str, Any], out: Path, recorder: EpochRecorder, data: Path, device: str
) -> dict[str, Any]:
    """The results of the run: the best epoch, and the validation and test parts scored again.

    Args:
        spec: The checked job spec.
        out: The output folder (``best.pt`` is read from it).
        recorder: The callbacks of the training (its best epoch and the epochs run).
        data: The ``data.yaml`` (or the folder of a classification dataset).
        device: The torch device.

    Returns:
        The results (see :func:`train`).

    Raises:
        RuntimeError: Ultralytics finished without completing an epoch.
    """
    p, classes, task = spec["params"], spec["classes"], spec["task"]
    points = int(spec.get("num_keypoints") or 0)
    if not recorder.best:
        raise RuntimeError("Ultralytics finished without completing an epoch.")
    epochs = int(p["epochs"])
    results: dict[str, Any] = {
        "metric": spec["metric"],
        "best_epoch": recorder.best["epoch"],
        "fold_epoch": p.get("fold_epoch", "best"),  # the epoch kept: the best one or the last (#980)
        "epochs_run": recorder.ran,
        "stopped_early": recorder.ran < epochs,
        "val": {**recorder.best["scores"], "classes": classes},
        "test": None,
    }
    if task != "classification":
        # the parts are scored again with the COCO evaluation of the other workers (Ultralytics'
        # numbers of the best epoch stay under "ultralytics"), so the mAP of every family compares
        emit("progress", phase="evaluating", epoch=recorder.ran, epochs=epochs)
        best = YOLO(str(out / "best.pt"))
        kept: list[Any] = []
        val = evaluate_part(best, spec["parts"]["val"], spec, device, None, evaluations=kept)
        ultralytics = score_numbers(recorder.best["scores"])
        cis = metric_ci.detection_cis(kept[0].threshold_hits(classes) if kept else [])  # every mAP (#4235)
        results["val"] = {**val, "ultralytics": ultralytics, "classes": classes, "cis": cis}
        results["map_source"] = "coco"
        if task == "keypoints":
            results["oks"] = oks_convention(spec.get("keypoint_sigmas"), points)
        if spec["parts"].get("test"):
            suggested = val.get("suggested_threshold")
            test = evaluate_part(best, spec["parts"]["test"], spec, device, suggested, keep_hits=True)
            results["test"] = {**test, "classes": classes}
            metric_ci.add_detection_ci(out, results["test"])
    elif spec["parts"].get("test"):
        emit("progress", phase="evaluating", epoch=recorder.ran, epochs=epochs)
        metrics = YOLO(str(out / "best.pt")).val(
            data=str(data),
            split="test",
            imgsz=int(p["image_size"]),
            batch=int(p["batch_size"]),
            device=device_arg(device),
            plots=False,
            verbose=False,
        )
        results["test"] = {**scores_of(metrics, classes, task, suggest=False), "classes": classes}
    return results


def train(spec: dict[str, Any]) -> dict[str, Any]:
    """Train with Ultralytics, keep the best epoch by the selection metric, evaluate the test part.

    Writes ``best.pt``, ``last.pt``, ``yolo_state.json`` and ``results.json`` to ``output_dir``.

    Args:
        spec: The checked job spec.

    Returns:
        The results: ``metric``, ``best_epoch``, ``epochs_run``, ``stopped_early``, ``val`` and ``test``
        (``None`` without a test part). For detection, instances and pose the parts are scored by
        ``yolo_eval.evaluate_part`` (``map_source`` ``"coco"``) and ``val`` keeps Ultralytics' numbers of
        the best epoch under ``ultralytics``.

    Raises:
        SpecError: ultralytics is not installed.
        run_failures.DeviceError: The device the run asked for is not available.
        run_failures.CodedFailure: Nothing to resume from, or the training changed since it stopped.
        run_failures.OutOfMemory: The GPU ran out of memory.
    """
    if YOLO is None:
        raise SpecError("The ultralytics package is not installed in the training environment.")
    p, task = spec["params"], spec["task"]
    out = Path(spec["output_dir"])
    out.mkdir(parents=True, exist_ok=True)
    device, use_amp = _setup(spec)
    techniques = spec["augmentations"]
    points = int(spec.get("num_keypoints") or 0)
    augmentation, flip_idx, unsupported = augmentation_args(techniques, bool(p["mosaic"]), task, points)
    warn_unsupported(spec, unsupported)
    emit("log", message=f"Resize: {p['resize']}. Mosaic: {'on' if p['mosaic'] else 'off'}.")
    root = Path(tempfile.mkdtemp(prefix="yolo-data-", dir=Path.cwd()))
    try:
        data = prepare_dataset(spec, root, flip_idx)
        state = read_state(out) if spec.get("resume") else None
        recorder = EpochRecorder(spec, out, state)
        args = train_args(spec, device, use_amp, data, out, augmentation)
        _fit(spec, out, recorder, args, data)
        results = _results(spec, out, recorder, data, device)
    finally:
        shutil.rmtree(root, ignore_errors=True)
        shutil.rmtree(
            out / RUN_NAME, ignore_errors=True
        )  # Ultralytics' own copies: last.pt and best.pt are kept
    (out / "results.json").write_text(json.dumps(results), encoding="utf-8")
    return results


def export_args(fmt: str, size: int, opset: int) -> dict[str, Any]:
    """The arguments of Ultralytics' ``export`` for a format.

    Args:
        fmt: ``onnx`` or ``torchscript``.
        size: the square input side the model was trained at.
        opset: the ONNX opset.

    Returns:
        Keyword arguments of ``YOLO.export``: on the CPU, batch 1 at ``size``; ONNX with ``opset``, a fixed
        input size and not simplified (simplifying needs packages the training environment does not have).

    Raises:
        SpecError: an unknown format.
    """
    if fmt not in EXPORT_FORMATS:
        raise SpecError(f"Unknown export format '{fmt}'.")
    args: dict[str, Any] = {"format": fmt, "imgsz": size, "device": "cpu", "batch": 1}
    if fmt == "onnx":
        args.update(opset=opset, simplify=False, dynamic=False)
    return args


def export_weights(checkpoint: Path, fmt: str, size: int, opset: int, output: Path) -> dict[str, Any]:
    """Export Ultralytics weights with Ultralytics' own exporter, in its own output format.

    The weights are copied to a temporary folder first: Ultralytics writes the export next to them.

    Args:
        checkpoint: the model's ``best.pt`` (an Ultralytics checkpoint).
        fmt: ``onnx`` or ``torchscript``.
        size: the square input side the model was trained at.
        opset: the ONNX opset.
        output: the file to write.

    Returns:
        ``{"inputs", "outputs", "opset", "exporter"}``: the input shape (batch 1, 3×size×size, RGB 0..1),
        ``["ultralytics"]`` (Ultralytics' output format), the opset (``None`` for TorchScript) and
        ``ultralytics``.

    Raises:
        SpecError: ultralytics is not installed, or an unknown format.
        ValueError: the weights name code that is not allowed: Ultralytics would run it while reading them
            (the model may come from an imported package, #1658).
    """
    if YOLO is None:
        raise SpecError("ultralytics is not installed in the training environment.")
    safe_load.check_globals(checkpoint)
    args = export_args(fmt, size, opset)
    with tempfile.TemporaryDirectory() as work:
        weights = Path(work) / "model.pt"
        shutil.copy2(checkpoint, weights)
        made = YOLO(str(weights)).export(**args)
        shutil.move(str(made), str(output))
    return {
        "inputs": {"images": ["1", "3", str(size), str(size)]},
        "outputs": ["ultralytics"],
        "opset": opset if fmt == "onnx" else None,
        "exporter": "ultralytics",
    }


def check_answers(found: Any, task: str) -> dict[str, np.ndarray]:
    """What one Ultralytics ``Results`` answers, by the names of ``onnx_check``'s tolerances.

    Args:
        found: The ``Results`` of the photo.
        task: ``classification``, ``detection``, ``instance`` or ``keypoints``.

    Returns:
        A classifier's class probabilities as ``logits``; else the ``boxes`` (xyxy pixels), ``scores`` and
        ``labels``, and for a pose model the ``keypoints`` (pixels) and their ``keypoints_scores``.
    """
    if task == "classification":
        return {"logits": np.asarray(found.probs.data.cpu().numpy(), dtype=np.float32)}
    boxes = found.boxes
    answers = {
        "boxes": np.asarray(boxes.xyxy.cpu().numpy(), dtype=np.float32).reshape(-1, 4),
        "scores": np.asarray(boxes.conf.cpu().numpy(), dtype=np.float32).reshape(-1),
        "labels": np.asarray(boxes.cls.cpu().numpy()).astype(np.int64).reshape(-1),
    }
    if task == "keypoints" and found.keypoints is not None:
        points = np.asarray(found.keypoints.data.cpu().numpy(), dtype=np.float32)
        answers["keypoints"], answers["keypoints_scores"] = points[..., :2], points[..., 2]
    return answers


def compare_onnx(
    checkpoint: Path, path: Path, task: str, image: str | None, size: int, kind: str = "onnx"
) -> dict[str, Any]:
    """Predict one photo with the PyTorch weights and with the exported file through Ultralytics, and compare.

    Both go through Ultralytics' ``predict`` on the CPU (the same letterbox and post-processing), so what is
    compared is what a person gets. The exported file is run once to warm up, then :data:`CHECK_RUNS` times
    timed (Ultralytics' own inference time).

    Args:
        checkpoint: The model's ``best.pt``.
        path: The exported file.
        task: Kind of task.
        image: Path of a validation image (None: a fixed random picture).
        size: The square input side.
        kind: ``onnx`` or ``torchscript``: the format of the file, which names the result keys.

    Returns:
        ``{"<kind>_check": {"passed", "max_diff", "tolerance", "output", "task"}, "<kind>_ms": mean ms}``.

    Raises:
        SpecError: ultralytics is not installed.
        ImportError: onnxruntime is not installed.
        ValueError: the weights name code that is not allowed.
    """
    if YOLO is None:
        raise SpecError("ultralytics is not installed in the training environment.")
    if kind == "onnx" and onnx_check.onnxruntime is None:
        raise ImportError("onnxruntime is not installed in the training environment.")
    safe_load.check_globals(checkpoint)
    pixels = onnx_check.picture(image, size)  # 3×S×S RGB 0..1; Ultralytics reads arrays as BGR 0..255
    photo = np.ascontiguousarray((pixels.transpose(1, 2, 0)[:, :, ::-1] * 255.0).round().astype(np.uint8))
    options = {"imgsz": size, "conf": CHECK_CONF, "device": "cpu", "verbose": False}
    expected = check_answers(YOLO(str(checkpoint)).predict(photo, **options)[0], task)
    exported = YOLO(str(path))
    exported.predict(photo, **options)  # the warm-up run is not timed
    runs = [exported.predict(photo, **options)[0] for _ in range(CHECK_RUNS)]
    got = check_answers(runs[-1], task)
    names = list(expected)
    found = onnx_check.compare(names, [expected[n] for n in names], [got.get(n, np.zeros(0)) for n in names])
    ms = sum(float((r.speed or {}).get("inference") or 0.0) for r in runs) / len(runs)
    return {f"{kind}_check": {**found, "task": task}, f"{kind}_ms": round(ms, 2)}


def check_onnx(
    checkpoint: Path, path: Path, task: str, image: str | None, size: int, kind: str = "onnx"
) -> dict[str, Any]:
    """:func:`compare_onnx`, with a failure of the check itself kept as its result (the file stands, #1764).

    Args:
        checkpoint: The model's ``best.pt``.
        path: The exported file.
        task: Kind of task.
        image: Path of a validation image (None: a fixed random picture).
        size: The square input side.
        kind: ``onnx`` or ``torchscript``.

    Returns:
        What :func:`compare_onnx` returns, or ``{"<kind>_check": {"passed": None, "error": message}}``.
    """
    try:
        return compare_onnx(checkpoint, path, task, image, size, kind)
    except Exception as exc:  # noqa: BLE001 - the file is good; the check could not run
        return {f"{kind}_check": {"passed": None, "error": str(exc) or type(exc).__name__}}


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    return run(argv, load_spec, train)


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
