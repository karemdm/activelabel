"""Detection, instance segmentation and keypoints worker (torchvision): ``python detection.py spec.json``.

Standalone, like ``classification.py``: it imports the standard library, numpy, torch, torchvision and PIL
at the top of the module, so it runs in the training environment (which has no ActiveLabel) and its pure
helpers (spec parsing) can be tested without torch. The images and targets are in ``detection_data.py``,
the validation in ``detection_eval.py``; IoU, OKS and the COCO-style AP are in ``coco_metrics.py``, shared
with the YOLO worker.

Spec ``parts`` items are ``{"path", "objects": [{"label", "bbox", "polygons", "keypoints"}]}`` with
relative coordinates (ActiveLabel labels, ``labels.py``); ``label`` is the 0-based class index (the model
gets class + 1,
0 being the background). An image without objects is a background image (an empty target).

Output: one JSON object per line on stdout (``log``, ``warning``, ``setup``, ``progress``, ``epoch``,
``done``, ``error``).
Files written to ``output_dir``: ``best.pt``, ``last.pt``, ``results.json``.
"""

from __future__ import annotations

import json
import os
import sys
import time
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torchvision
from torchvision.models.detection.faster_rcnn import FastRCNNPredictor
from torchvision.models.detection.keypoint_rcnn import KeypointRCNNPredictor
from torchvision.models.detection.mask_rcnn import MaskRCNNPredictor

try:
    from activelabel.training.workers import (
        augment,
        hf_models,
        hub_download,
        metric_ci,
        options,
        parent_watch,
    )
    from activelabel.training.workers.coco_metrics import oks_convention
    from activelabel.training.workers.common import (
        SpecError,
        batch_fields,
        emit,
        model_meta,
        parts_note,
        read_spec,
        report_step,
        run,
        save_checkpoint,
        save_last,
        seed_everything,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import augment  # type: ignore[no-redef]
    import hf_models  # type: ignore[no-redef]
    import hub_download  # type: ignore[no-redef]
    import metric_ci  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    from coco_metrics import oks_convention  # type: ignore[no-redef]
    from common import (  # type: ignore[no-redef]
        SpecError,
        batch_fields,
        emit,
        model_meta,
        parts_note,
        read_spec,
        report_step,
        run,
        save_checkpoint,
        save_last,
        seed_everything,
    )

try:
    from activelabel.training.workers import resuming, sampling_weights, scheduling
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import resuming  # type: ignore[no-redef]
    import sampling_weights  # type: ignore[no-redef]
    import scheduling  # type: ignore[no-redef]

try:
    from activelabel.training.workers.detection_data import make_loader
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from detection_data import make_loader  # type: ignore[no-redef]

try:
    from activelabel.training.workers.detection_eval import epoch_scores, evaluate, set_score_thresh
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from detection_eval import epoch_scores, evaluate, set_score_thresh  # type: ignore[no-redef]

METRICS = ("map50_95", "map50")
#: The keypoints are also selected by the OKS mAP of their points (#1773).
KEYPOINT_METRICS = ("kp_map50_95", "kp_map50", *METRICS)
#: Selection metrics of an instance segmentation: the mask mAP first, what the model draws.
INSTANCE_METRICS = ("mask_map50_95", "mask_map50", *METRICS)
#: The metric that decides between epochs the selection metric scores the same, higher being better: the
#: PCK of the keypoints (#2233), the mean best box or mask IoU of the true objects otherwise (#4239).
TIE_METRICS = {"keypoints": "pck", "detection": "boxes", "instance": "masks"}
TASKS = ("detection", "instance", "keypoints")
MAX_SIDE_FACTOR = 1.667  # torchvision's default max_size / min_size (1333 / 800)


# ---------------------------------------------------------------------------
# Spec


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
    if spec["family"] == "transformers":
        if spec["task"] == "keypoints":
            raise SpecError("The transformers family has no keypoint models.")
        try:
            hf_models.split_id(str(spec["model"]))
        except ValueError as exc:
            raise SpecError(str(exc)) from None
    elif spec["family"] != "torchvision":
        raise SpecError(f"This worker trains torchvision and transformers models, not {spec['family']}.")
    allowed = {"keypoints": KEYPOINT_METRICS, "instance": INSTANCE_METRICS}.get(spec["task"], METRICS)
    if spec["metric"] not in allowed:
        raise SpecError(f"The selection metric must be one of: {', '.join(allowed)}.")
    if spec["task"] == "keypoints" and int(spec.get("num_keypoints") or 0) < 1:
        raise SpecError("The labels have no keypoints.")
    return dict(spec)


def split_note(spec: dict[str, Any]) -> str:
    """One-line description of the data, for the log.

    Args:
        spec: The job spec (``parts``, ``classes`` and optionally ``fold``).

    Returns:
        The sentence with image counts per part, the fold, the classes and the training objects.
    """
    objects = sum(len(i.get("objects", [])) for i in spec["parts"]["train"])
    return f"{parts_note(spec)} Classes: {len(spec['classes'])}. Training objects: {objects}."


# ---------------------------------------------------------------------------
# Model and training


def _new_conv(old: Any, out_channels: int, torch: Any, kernel: int, padding: int, prior: float | None) -> Any:
    """A new convolution with the input channels of ``old``, small random weights and a prior-based bias.

    Args:
        old: The convolution it replaces (gives ``in_channels``).
        out_channels: Output channels of the new layer.
        torch: The torch module.
        kernel: Kernel size.
        padding: Padding.
        prior: Expected foreground probability for the bias initialization; ``None`` or 0 gives a zero bias.

    Returns:
        The new ``Conv2d``.
    """
    conv = torch.nn.Conv2d(old.in_channels, out_channels, kernel, padding=padding)
    torch.nn.init.normal_(conv.weight, std=0.01)
    bias = -float(np.log((1 - prior) / prior)) if prior else 0.0
    torch.nn.init.constant_(conv.bias, bias)
    return conv


def replace_heads(
    model: Any, model_id: str, classes_with_background: int, num_keypoints: int, torch: Any
) -> None:
    """Replace the predictors of a COCO-pretrained model for this project's classes.

    Args:
        model: The torchvision detection model, changed in place.
        model_id: The torchvision model name (picks the mask or keypoint predictor).
        classes_with_background: Project classes plus the background.
        num_keypoints: Points per object (for ``keypointrcnn`` models).
        torch: The torch module.
    """
    n = classes_with_background
    if hasattr(model, "roi_heads"):
        predictor = model.roi_heads.box_predictor
        model.roi_heads.box_predictor = FastRCNNPredictor(predictor.cls_score.in_features, n)
        if model_id.startswith("maskrcnn"):
            old = model.roi_heads.mask_predictor
            model.roi_heads.mask_predictor = MaskRCNNPredictor(old.conv5_mask.in_channels, 256, n)
        if model_id.startswith("keypointrcnn"):
            old = model.roi_heads.keypoint_predictor
            model.roi_heads.keypoint_predictor = KeypointRCNNPredictor(
                old.kps_score_lowres.in_channels, num_keypoints
            )
        return
    head = model.head.classification_head
    if model_id.startswith("ssd"):
        for block in head.module_list:
            old = block[-1]
            anchors = old.out_channels // head.num_columns
            new = torch.nn.Conv2d(old.in_channels, anchors * n, old.kernel_size, padding=old.padding)
            torch.nn.init.xavier_uniform_(new.weight)
            torch.nn.init.zeros_(new.bias)
            block[-1] = new
        head.num_columns = n
        return
    # RetinaNet and FCOS: a new final convolution keeps the pretrained tower
    head.cls_logits = _new_conv(head.cls_logits, head.num_anchors * n, torch, 3, 1, 0.01)
    head.num_classes = n


def build_model(spec: dict[str, Any], pretrained: bool) -> Any:
    """The model with predictors for the project's classes: torchvision's (+ background) or transformers'.

    A ``transformers`` model (``<architecture>:<checkpoint>``: DETR, RT-DETR, Mask2Former) is wrapped by
    ``hf_models.HfDetector`` so that it trains and evaluates like torchvision's; its whole encoder trains in
    fine-tuning. Its input is normalized as ``imagenet_input`` says (a trained model's checkpoint records it).

    Args:
        spec: The job spec (``model``, ``classes``, ``start``, ``params``, ``num_keypoints`` and, when the
            model is rebuilt from a checkpoint, ``imagenet_input``).
        pretrained: Start from COCO weights (downloads them when needed) instead of random ones.

    Returns:
        The model.

    Raises:
        SpecError: torchvision has no such detection model, or transformers is missing or has no such model.
    """
    p, model_id = spec["params"], spec["model"]
    if spec.get("family") == "transformers":  # DETR, RT-DETR, Mask2Former (#606)
        try:
            arch, _ = hf_models.split_id(str(model_id))
            net = hf_models.build_network(str(model_id), len(spec["classes"]), pretrained)
        except (ImportError, ValueError) as exc:
            raise SpecError(str(exc)) from None
        thresh = float(p.get("score_thresh", 0.05))
        return hf_models.HfDetector(net, arch, thresh, imagenet=spec.get("imagenet_input"))
    builder = getattr(torchvision.models.detection, model_id, None)
    if builder is None:
        raise SpecError(f"torchvision has no detection model '{model_id}'.")
    n = len(spec["classes"]) + 1
    keypoints = int(spec.get("num_keypoints") or 0)
    extra: dict[str, Any] = {}
    if not model_id.startswith("ssd"):  # SSDlite has a fixed 320 pixel input
        size = int(p["image_size"])
        extra = {"min_size": size, "max_size": int(size * MAX_SIDE_FACTOR)}
    if pretrained:
        if spec["start"] == "finetune":
            extra["trainable_backbone_layers"] = int(p.get("trainable_backbone_layers", 3))
        model = builder(weights="DEFAULT", **extra)
        replace_heads(model, model_id, n, keypoints, torch)
    else:
        if model_id.startswith("keypointrcnn"):
            extra["num_keypoints"] = keypoints
        model = builder(weights=None, weights_backbone=None, num_classes=n, **extra)
    set_score_thresh(model, float(p.get("score_thresh", 0.05)))
    return model


def make_optimizer(spec: dict[str, Any], model: Any, torch: Any) -> Any:
    """Optimizer for the start mode.

    Heads only (transfer), backbone at a lower rate (fine-tuning) or everything (scratch).
    The backbone includes the feature pyramid.

    Args:
        spec: The job spec (``start`` and ``params``).
        model: The detection model; in ``transfer`` mode its backbone is frozen.
        torch: The torch module.

    Returns:
        The optimizer (SGD, Adam or AdamW as in ``params.optimizer``).

    Raises:
        SpecError: Nothing in the model is trainable.
    """
    p = spec["params"]
    lr, start = float(p["lr"]), spec["start"]
    backbone_ids = {id(x) for x in model.backbone.parameters()}
    backbone = [x for x in model.parameters() if id(x) in backbone_ids]
    heads = [x for x in model.parameters() if id(x) not in backbone_ids]
    if start == "transfer":
        for param in backbone:
            param.requires_grad = False
        groups = [{"params": heads, "lr": lr}]
    elif start == "finetune":
        groups = [
            {"params": [x for x in backbone if x.requires_grad], "lr": lr * float(p["backbone_lr_factor"])},
            {"params": heads, "lr": lr},
        ]
    else:
        groups = [{"params": backbone + heads, "lr": lr}]
    groups = [g for g in groups if g["params"]]
    if not groups:
        raise SpecError("The model has nothing to train.")
    kwargs: dict[str, Any] = {"weight_decay": float(p["weight_decay"])}
    name = p["optimizer"]
    if name == "sgd":
        return torch.optim.SGD(groups, momentum=0.9, **kwargs)
    if name == "adam":
        return torch.optim.Adam(groups, **kwargs)
    return torch.optim.AdamW(groups, **kwargs)


def train_epoch(model: Any, loader: Any, stepper: Any, device: str, on_step: Any = None) -> float:
    """One training pass; returns the mean of the summed model losses per image batch.

    Args:
        model: The detection model in training mode.
        loader: Data loader of ``(images, targets)`` batches.
        stepper: The training steps (``scheduling.Stepper``: optimizer, schedule, mixed precision, gradient
            accumulation).
        device: Torch device name.
        on_step: Called with ``(step, steps)`` after each batch (optional).

    Returns:
        The mean loss per batch.

    Raises:
        RuntimeError: The loss is not finite.
    """
    total, count = 0.0, 0
    steps = len(loader)
    amp = stepper.precision
    for step, (images, targets) in enumerate(loader, start=1):
        images = [i.to(device) for i in images]
        targets = [{k: v.to(device) for k, v in t.items()} for t in targets]
        with amp.autocast():
            loss: Any = sum(model(images, targets).values())  # a torch tensor (sum starts from the int 0)
        stepper(loss, step, steps)
        total += float(loss.detach())
        count += 1
        if on_step:
            on_step(step, steps)
    return total / count if count else 0.0


def batch_loss(model: Any, batch: Any, device: str) -> Any:
    """Summed training losses of one ``(images, targets)`` batch (to find the batch size that fits the GPU).

    Args:
        model: The detection model in training mode.
        batch: ``(images, targets)`` as the loader gives them.
        device: Torch device name.

    Returns:
        The loss tensor.
    """
    images, targets = batch
    images = [i.to(device) for i in images]
    targets = [{k: v.to(device) for k, v in t.items()} for t in targets]
    return sum(model(images, targets).values())


def _prepare(spec: dict[str, Any]) -> tuple[str, Any]:
    """Seed the training, pick its device and mixed precision, and report them (``setup`` events).

    Args:
        spec: The checked job spec.

    Returns:
        The device and the precision (``scheduling.Precision``).

    Raises:
        run_failures.DeviceError: The device the run asked for is not available.
    """
    p = spec["params"]
    seed_everything(int(spec.get("seed", p["seed"])), torch)
    deterministic = bool(p.get("deterministic", False))
    options.make_deterministic(deterministic)
    emit("setup", reproducibility=options.reproducibility(int(spec.get("seed", p["seed"])), deterministic))
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    emit("log", message=f"Device: {device}. {split_note(spec)}")
    use_amp, amp_note = scheduling.amp_enabled(str(p["amp"]), device)
    if amp_note:
        emit("warning", message=amp_note, code="amp_needs_cuda", params={})
    emit("setup", device=device, amp=use_amp)
    return device, scheduling.Precision(use_amp)


def _loader_of(spec: dict[str, Any], batch: int, workers: int, generator: Any) -> Any:
    """The loader factory of the training: ``loader(items, train)`` with the spec's sampling of the images.

    Args:
        spec: The checked job spec.
        batch: images per batch.
        workers: loader processes.
        generator: random generator of the shuffling.

    Returns:
        :func:`make_loader` with everything but the items and the training flag.
    """
    p = spec["params"]
    sampling = str(p.get("sampling", "uniform"))
    groups = [sorted({o["label"] for o in item["objects"]}) for item in spec["parts"]["train"]]
    draws = sampling_weights.sample_weights(groups, sampling)
    emit("log", message=sampling_weights.describe_sampling(sampling, draws))
    return partial(
        make_loader,
        task=spec["task"],
        keypoints=int(spec.get("num_keypoints") or 0),
        augmentations=spec["augmentations"],
        size=int(p["image_size"]),
        resize=str(p["resize"]),
        batch_size=batch,
        workers=workers,
        generator=generator,
        weights=draws,
    )


def _fit_batch(
    spec: dict[str, Any], model: Any, optimizer: Any, loader: Any, precision: Any, device: str, batch: int
) -> int:
    """The largest batch up to the one asked for that fits in the GPU memory (then the seed again).

    Args:
        spec: The checked job spec.
        model: the model on its device.
        optimizer: its optimizer.
        loader: the loader factory (:func:`_loader_of`).
        precision: the mixed precision of the training.
        device: the CUDA device.
        batch: the batch asked for.

    Returns:
        The batch that fits.

    Raises:
        run_failures.OutOfMemory: Not even a batch of 1 image fits in the GPU memory.
    """
    try_batch = partial(
        options.probe,
        model=model,
        loader_of=partial(loader, spec["parts"]["train"], False),
        loss_of=partial(batch_loss, device=device),
        precision=precision,
        optimizer=optimizer,
    )
    batch = options.fit_batch(try_batch, batch, emit, 1, torch.cuda.empty_cache)
    seed_everything(int(spec.get("seed", spec["params"]["seed"])), torch)  # the probe drew random numbers
    return batch


def _meta(spec: dict[str, Any]) -> dict[str, Any]:
    """What a checkpoint records about its model.

    Args:
        spec: The checked job spec.

    Returns:
        Classes, model, family, task, keypoints, image size and resize policy; for a transformers model,
        whether its input is normalized with the ImageNet mean and deviation (``imagenet_input``).
    """
    hf: dict[str, Any] = {}
    if spec["family"] == "transformers":
        arch, _ = hf_models.split_id(str(spec["model"]))
        hf["imagenet_input"] = hf_models.imagenet_input(arch, spec.get("imagenet_input"))
    return {
        "classes": spec["classes"],
        **model_meta(spec),
        "task": spec["task"],
        "num_keypoints": int(spec.get("num_keypoints") or 0),
        **hf,
    }


def _results(
    spec: dict[str, Any], best: dict[str, Any], ran: int, model: Any, loader: Any, device: str
) -> dict[str, Any]:
    """The results of the training, with the test part evaluated on the best weights; ``results.json``.

    Args:
        spec: The checked job spec.
        best: the best epoch and its scores.
        ran: epochs trained.
        model: the model (its best weights are loaded for the test part).
        loader: the loader factory (:func:`_loader_of`).
        device: the device.

    Returns:
        ``metric``, ``best_epoch``, ``fold_epoch``, ``epochs_run``, ``stopped_early``, ``val`` and ``test``
        (``None`` without a test part), plus ``oks`` for keypoints.
    """
    p, classes, parts, out = spec["params"], spec["classes"], spec["parts"], Path(spec["output_dir"])
    epochs = int(p["epochs"])
    results: dict[str, Any] = {
        "metric": spec["metric"],
        "best_epoch": best["epoch"],
        "fold_epoch": p.get("fold_epoch", "best"),  # the epoch kept: the best one or the last (#980)
        "epochs_run": ran,
        "stopped_early": ran < epochs,
        "val": {**best["scores"], "classes": classes, **({"cis": best["cis"]} if best.get("cis") else {})},
        "test": None,
    }
    if spec["task"] == "keypoints":
        results["oks"] = oks_convention(spec.get("keypoint_sigmas"), int(spec.get("num_keypoints") or 0))
    if parts.get("test"):
        emit("progress", phase="evaluating", epoch=ran, epochs=epochs)
        state = torch.load(out / "best.pt", map_location=device)
        model.load_state_dict(state["state_dict"])
        suggested = results["val"].get("suggested_threshold")
        results["test"] = {
            **evaluate(model, loader(parts["test"], False), spec, device, torch, suggested, keep_hits=True),
            "classes": classes,
        }
        metric_ci.add_detection_ci(out, results["test"])
    (out / "results.json").write_text(json.dumps(results), encoding="utf-8")
    return results


def _tie(spec: dict[str, Any], scores: dict[str, float], evaluation: Any) -> float | None:
    """The tie-breaking metric of an epoch (:data:`TIE_METRICS`), rounded so that float noise never decides.

    Args:
        spec: The checked job spec.
        scores: The validation scores of the epoch.
        evaluation: its ``DetectionEvaluation`` (None when the evaluation kept none).

    Returns:
        The PCK of the keypoints, the mean best box or mask IoU otherwise; None without one.
    """
    key = TIE_METRICS.get(spec["task"])
    if key == "pck":
        value = scores.get(key)
    else:
        value = evaluation.mean_iou(key) if key and evaluation is not None else None
    return None if value is None else round(float(value), 5)


def _ties(spec: dict[str, Any], tie: float | None, best: dict[str, Any]) -> tuple[float | None, float | None]:
    """The tie-breaking metric of this epoch and of the best one (#2233, #4239).

    Args:
        spec: The checked job spec.
        tie: the tie-breaking metric of this epoch (:func:`_tie`).
        best: The best epoch so far (``{}`` before the first); its ``tie``, or the PCK among its scores for a
            run resumed from before #4239.

    Returns:
        ``(this epoch, best epoch)``; the best one is None when it has none (the earlier epoch then stays).
    """
    if "tie" in best:
        return tie, best["tie"]
    return tie, (best.get("scores") or {}).get(TIE_METRICS.get(spec["task"]) or "")


def train(spec: dict[str, Any]) -> dict[str, Any]:
    """Train, keep the best epoch by the selection metric, evaluate the test part.

    Writes ``best.pt``, ``last.pt`` and ``results.json`` to ``output_dir``.

    Args:
        spec: The checked job spec.

    Returns:
        The results: ``metric``, ``best_epoch``, ``epochs_run``, ``stopped_early``, ``val`` and
        ``test`` (``None`` without a test part).

    Raises:
        SpecError: A model the worker cannot use.
        run_failures.DeviceError: The device the run asked for is not available.
        run_failures.CodedFailure: Nothing to resume from, or the training changed since it stopped.
        run_failures.OutOfMemory: Not even a batch of 1 image fits in the GPU memory.
        augment.AugmentError: A technique the worker cannot apply.
        RuntimeError: The loss is not finite.
    """
    p, metric = spec["params"], spec["metric"]
    out = Path(spec["output_dir"])
    out.mkdir(parents=True, exist_ok=True)
    device, precision = _prepare(spec)
    batch = int(p["batch_size"])
    techniques = spec["augmentations"]
    augment.check_objects(techniques)
    emit("log", message=f"Augmentation: {augment.describe(techniques)}. Resize: {p['resize']}.")
    generator = torch.Generator().manual_seed(int(p["seed"]))
    parts = spec["parts"]
    # a resumed training goes on with the batch of the interrupted one (no new probe of the GPU)
    resumed = (
        resuming.load_resume(out / "last.pt", str(spec.get("digest") or "")) if spec.get("resume") else None
    )
    if resumed is not None:
        batch = int(resumed["resume"]["batch"])
    loader = _loader_of(spec, batch, 4 if device.startswith("cuda") else 0, generator)
    train_loader, val_loader = loader(parts["train"], True), loader(parts["val"], False)
    model = build_model(spec, pretrained=spec["start"] != "scratch")
    model.to(device)
    optimizer = make_optimizer(spec, model, torch)
    if device.startswith("cuda") and resumed is None:  # the largest batch up to the one asked for that fits
        batch = _fit_batch(spec, model, optimizer, loader, precision, device, batch)
        loader = partial(loader, batch_size=batch)
        train_loader, val_loader = loader(parts["train"], True), loader(parts["val"], False)
    accumulate, grad_clip = int(p.get("accumulate", 1)), float(p.get("grad_clip", 0.0))
    emit("setup", **batch_fields(p, batch))
    epochs, patience = int(p["epochs"]), int(p["patience"])
    lower = bool(spec.get("lower_is_better"))  # an error metric (#619)
    updates = scheduling.updates_per_epoch(len(train_loader), accumulate)  # the schedule counts updates
    schedule = scheduling.LrSchedule(
        optimizer, str(p["scheduler"]), epochs, updates, int(p["warmup_epochs"]), lower=lower
    )
    ema = scheduling.Ema(model) if bool(p.get("ema", False)) else None  # evaluated and saved (#330)
    stepper = scheduling.Stepper(optimizer, precision, schedule, accumulate, grad_clip, ema)
    scored = ema.module if ema is not None else model  # the weights that are evaluated and saved
    best: dict[str, Any] = {}
    best_evaluation: Any = None  # of the best epoch; none when it was before a resume
    since_best, ran = 0, 0
    if resumed is not None:
        model.load_state_dict(resumed["state_dict"])
        loop = resuming.restore(resumed["resume"], optimizer, schedule, precision, generator, ema)
        best, since_best, ran = loop["best"], int(loop["since_best"]), int(loop["epoch"])
        emit("resumed", epoch=ran)
        emit("log", message=f"Resumed after epoch {ran} of {epochs}.")
    meta = _meta(spec)
    for epoch in resuming.epochs_left(ran, since_best, patience, epochs):
        started = time.monotonic()
        model.train()
        train_loss = train_epoch(model, train_loader, stepper, device, partial(report_step, epoch, epochs))
        kept: list[Any] = []
        scores = evaluate(scored, val_loader, spec, device, torch, evaluations=kept)
        schedule.end_epoch(scores[metric])
        ran = epoch
        tie = _tie(spec, scores, kept[0] if kept else None)
        improved = scheduling.keeps(
            scores[metric], best["scores"][metric] if best else None, lower, p, _ties(spec, tie, best)
        )
        if improved:
            best, since_best = {"epoch": epoch, "scores": scores, "tie": tie}, 0
            best_evaluation = kept[0] if kept else None  # its hits give the intervals of the validation part
            save_checkpoint(out / "best.pt", scored, meta, epoch)
        else:
            since_best += 1
        state = {"epoch": epoch, "best": best, "since_best": since_best, "batch": batch}
        emit(
            "epoch",
            epoch=epoch,
            checkpoint=True,
            epochs=epochs,
            train_loss=train_loss,
            **epoch_scores(scores),
            lr=schedule.lr(),
            seconds=round(time.monotonic() - started, 2),
            best=improved,
        )
        # recorded by the server before last.pt moves past it: killed in between, the resume drops it (#4522)
        save_last(spec, model, meta, state, (optimizer, schedule, precision, generator, ema))
        if patience and since_best >= patience:
            emit("log", message=f"Early stopping: no improvement for {patience} epoch(s).")
            break
    cis = metric_ci.detection_cis(best_evaluation.threshold_hits(spec["classes"])) if best_evaluation else {}
    return _results(spec, {**best, "cis": cis}, ran, model, loader, device)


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
    hub_download.install(torch.hub)  # a cut download of pretrained weights goes on (#3437)
    sys.exit(main(sys.argv))
