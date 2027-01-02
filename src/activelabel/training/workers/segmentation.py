"""Semantic segmentation worker (docs/TRAINING.md): ``python segmentation.py spec.json``.

Same protocol as the classification worker: one JSON object per line on stdout (``log``,
``warning``, ``setup``, ``progress``, ``epoch``, ``done``, ``error``), and ``best.pt``, ``last.pt`` and
``results.json`` in ``output_dir``.

Standalone: besides the standard library it imports torch, torchvision, numpy, PIL and its sibling modules
(and ``segmentation_models_pytorch`` when installed), so it runs in the training environment, which has no
ActiveLabel.

It trains torchvision's models (``family`` ``torchvision``: DeepLabV3, FCN, LR-ASPP) and those of
segmentation_models_pytorch (``family`` ``smp``, #606: ``model`` is ``<decoder>:<encoder>``, for example
``Unet:resnet34``; the decoder, its segmentation head and the encoder play the parts of torchvision's
classifier and backbone), and SegFormer of Hugging Face ``transformers`` (``family`` ``transformers``:
``model`` is ``segformer:<checkpoint>``; ``hf_models.HfSemantic``).

Spec data (``parts[name]`` items)::

    {"path": "/abs/image.jpg",
     "objects": [{"label": 0, "polygons": [[[x, y], ...], ...], "bbox": [x, y, w, h]}, ...]}

``label`` is the index into ``spec["classes"]`` (a class name is accepted too); coordinates are
relative (0..1). In the mask, 0 is the background and class ``i`` is ``i + 1``.

The networks are built in ``segmentation_model.py``, the images and masks in ``segmentation_data.py`` and
the scores in ``segmentation_eval.py``; this module checks the spec and runs the training.
"""

from __future__ import annotations

import json
import os
import sys
import time
from functools import partial
from pathlib import Path
from typing import Any

import torch

try:
    from activelabel.training.workers import (
        augment,
        hf_models,
        hub_download,
        imbalance,
        options,
        parent_watch,
    )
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
    import imbalance  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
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
    from activelabel.training.workers import loss_functions, resuming, sampling_weights, scheduling
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import loss_functions  # type: ignore[no-redef]
    import resuming  # type: ignore[no-redef]
    import sampling_weights  # type: ignore[no-redef]
    import scheduling  # type: ignore[no-redef]


try:
    from activelabel.training.workers.segmentation_data import (
        IGNORE,
        MEAN,
        STD,
        count_box_only,
        make_loader,
        pixel_counts,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from segmentation_data import (  # type: ignore[no-redef]
        IGNORE,
        MEAN,
        STD,
        count_box_only,
        make_loader,
        pixel_counts,
    )

try:
    from activelabel.training.workers.segmentation_eval import (
        BACKGROUND,
        add_test_ci,
        evaluation,
        part_intervals,
        ratio,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from segmentation_eval import BACKGROUND, add_test_ci, evaluation, part_intervals, ratio  # type: ignore[no-redef]

try:
    from activelabel.training.workers.segmentation_model import (
        MODELS,
        SMP_STRIDE,
        build_model,
        head_modules,
        make_optimizer,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from segmentation_model import MODELS, SMP_STRIDE, build_model, head_modules, make_optimizer  # type: ignore[no-redef]

METRICS = ("miou", "dice", "pixel_accuracy")
AUX_WEIGHT = 0.5
ProgressFn = Any


# ---------------------------------------------------------------------------
# Spec


def load_spec(path: str | Path) -> dict[str, Any]:
    """Read and check ``spec.json``.

    Args:
        path: Path of the spec file.

    Returns:
        The spec as a dict.

    Raises:
        SpecError: missing keys, an unsupported task or model, no images or a fold ``"all"``.
    """
    spec = read_spec(path)
    if spec["task"] not in ("semantic", "segmentation"):
        raise SpecError(f"This worker trains semantic segmentation, not {spec['task']}.")
    if spec["family"] == "smp":
        if str(spec["model"]).count(":") != 1:
            raise SpecError(f"Unknown segmentation_models_pytorch model '{spec['model']}'.")
        if int(spec["params"]["image_size"]) % SMP_STRIDE:
            raise SpecError(f"These models take image sizes that are a multiple of {SMP_STRIDE}.")
    elif spec["family"] == "transformers":
        try:
            arch, _ = hf_models.split_id(str(spec["model"]))
        except ValueError as exc:
            raise SpecError(str(exc)) from None
        if arch not in hf_models.SEMANTIC:
            raise SpecError(f"'{spec['model']}' is not a semantic segmentation model.")
    elif spec["family"] != "torchvision" or spec["model"] not in MODELS:
        raise SpecError(f"Unknown semantic segmentation model '{spec['model']}'.")
    if spec["metric"] not in METRICS:
        raise SpecError(f"The selection metric must be one of: {', '.join(METRICS)}.")
    if not spec["classes"] or len(spec["classes"]) > 254:
        raise SpecError("Segmentation needs between 1 and 254 classes.")
    parts = spec["parts"]
    if len(parts["train"]) < 2:
        raise SpecError("Training needs at least 2 training images (batch normalization).")
    return dict(spec)


def split_folds_note(spec: dict[str, Any]) -> str:
    """One-line description of the data, for the log.

    Args:
        spec: The job spec (``parts``, ``classes`` and optionally ``fold``).

    Returns:
        The sentence with image counts per part, the fold and the number of classes.
    """
    return f"{parts_note(spec)} Classes: {len(spec['classes'])} + background."


# ---------------------------------------------------------------------------
# Training


def segmentation_loss(output: Any, masks: Any, loss_fn: Any) -> Any:
    """Cross-entropy of the main output plus ``AUX_WEIGHT`` times that of the aux output, if any.

    Args:
        output: The model output dict (``out`` and optionally ``aux``).
        masks: Class masks (N x H x W).
        loss_fn: Loss function ``(logits, masks)``.

    Returns:
        The loss tensor.
    """
    loss = loss_fn(output["out"], masks)
    if "aux" in output:
        loss = loss + AUX_WEIGHT * loss_fn(output["aux"], masks)
    return loss


def run_epoch(
    model: Any,
    loader: Any,
    device: str,
    torch: Any,
    loss_fn: Any,
    n_classes: int,
    stepper: Any = None,
    on_step: ProgressFn = None,
    per_image: list[list[list[int]]] | None = None,
    certainty: list[float] | None = None,
) -> tuple[float, list[list[int]]]:
    """One pass over a loader. Trains when ``stepper`` is given.

    Args:
        model: The network.
        loader: Data loader of ``(images, masks)`` batches.
        device: Torch device name.
        torch: The torch module.
        loss_fn: Loss function ``(logits, masks)``.
        n_classes: Number of mask values (classes plus the background).
        stepper: The training steps (``scheduling.Stepper``: optimizer, schedule, mixed precision, gradient
            accumulation); ``None`` evaluates without gradients.
        on_step: Called with ``(step, steps)`` after each batch (optional).
        per_image: when given, the confusion matrix of each image is appended to it (the interval of the
            test metric, #964).
        certainty: when given, ``[sum, pixels]``: the probability the model gives to the right class is
            added up over the pixels of the photo (:func:`add_certainty`, #4239).

    Returns:
        ``(mean loss per image, confusion matrix[true][predicted] of pixel counts)``; the pixels outside the
        photo (``IGNORE`` in the mask: letterbox bands, rotated corners) are not counted (#2847).

    Raises:
        RuntimeError: A training loss is not finite.
    """
    training = stepper is not None
    amp = stepper.precision if training else scheduling.Precision(False)
    total, count = 0.0, 0
    matrix = torch.zeros(n_classes * n_classes, dtype=torch.long, device=device)
    with torch.set_grad_enabled(training):
        for step, (images, masks) in enumerate(loader, start=1):
            images, masks = images.to(device), masks.to(device)
            with amp.autocast(training):
                output = model(images)
                loss = segmentation_loss(output, masks, loss_fn)
            if training:
                stepper(loss, step, len(loader))
            total += float(loss.detach()) * len(masks)
            count += len(masks)
            valid = masks != IGNORE
            pairs = masks * n_classes + output["out"].argmax(1)
            matrix += torch.bincount(pairs[valid], minlength=n_classes**2)
            if certainty is not None:
                add_certainty(certainty, output["out"], masks, valid, torch)
            if per_image is not None:
                per_image.extend(
                    torch.bincount(pair[inside], minlength=n_classes**2)
                    .reshape(n_classes, n_classes)
                    .tolist()
                    for pair, inside in zip(pairs, valid, strict=True)
                )
            if on_step:
                on_step(step, len(loader))
    return ratio(total, count), matrix.reshape(n_classes, n_classes).tolist()


def add_certainty(total: list[float], logits: Any, masks: Any, valid: Any, torch: Any) -> None:
    """Add up the probability given to the right class over the pixels of the photo (the CL's certainty).

    It moves while the mIoU stays the same, so it decides between two epochs the mIoU scores the same
    (#4239).

    Args:
        total: ``[sum of the probabilities, pixels]``, added to in place.
        logits: The ``(N, classes, H, W)`` output of the model.
        masks: The ``(N, H, W)`` class masks.
        valid: Where ``masks`` is not ``IGNORE`` (letterbox bands, rotated corners).
        torch: The torch module.
    """
    probs = logits.detach().float().softmax(1)
    right = probs.gather(1, torch.where(valid, masks, torch.zeros_like(masks)).unsqueeze(1)).squeeze(1)
    total[0] += float(right[valid].sum())
    total[1] += float(valid.sum())


def batch_loss(model: Any, batch: Any, device: str, loss_fn: Any) -> Any:
    """Loss of one ``(images, masks)`` batch (used to find the batch size that fits the GPU).

    Args:
        model: The network.
        batch: ``(images, masks)`` tensors.
        device: Torch device name.
        loss_fn: Loss function ``(logits, masks)``.

    Returns:
        The loss tensor.
    """
    images, masks = batch
    return segmentation_loss(model(images.to(device)), masks.to(device), loss_fn)


def _prepare(spec: dict[str, Any]) -> tuple[str, Any]:
    """Seed the training, pick its device and mixed precision, and report them (``setup`` events).

    Also warns about the objects that have a box but no polygon (drawn as filled rectangles).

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
    emit("log", message=f"Device: {device}. {split_folds_note(spec)}")
    use_amp, amp_note = scheduling.amp_enabled(str(p["amp"]), device)
    if amp_note:
        emit("warning", message=amp_note, code="amp_needs_cuda", params={})
    precision = scheduling.Precision(use_amp)
    emit("setup", device=device, amp=use_amp)
    boxes = count_box_only(spec["parts"])
    if boxes:
        emit(
            "warning",
            message=f"{boxes} object(s) have a box but no polygon: they are drawn as filled rectangles.",
            code="box_only_objects",
            params={"n": boxes},
        )
    return device, precision


def _loader_of(spec: dict[str, Any], batch: int, workers: int, generator: Any) -> Any:
    """The loader factory of the training: ``loader(items, techniques, train)`` with the spec's sampling.

    Args:
        spec: The checked job spec.
        batch: Images per batch.
        workers: Loader worker processes.
        generator: The random generator of the shuffling and the augmentations.

    Returns:
        :func:`make_loader` with everything but the images, the techniques and the training flag set.

    Raises:
        augment.AugmentError: A technique the worker cannot apply.
    """
    p = spec["params"]
    sampling = str(p.get("sampling", "uniform"))
    groups = [sorted({o["label"] for o in item["objects"]}) for item in spec["parts"]["train"]]
    draws = sampling_weights.sample_weights(groups, sampling)
    emit("log", message=sampling_weights.describe_sampling(sampling, draws))
    imbalance.warn(p, emit)  # balanced sampling and inverse class weights together favor rare classes twice
    loader = partial(
        make_loader,
        classes=spec["classes"],
        size=int(p["image_size"]),
        resize=str(p["resize"]),
        batch_size=batch,
        workers=workers,
        generator=generator,
        weights=draws,
    )
    techniques = spec["augmentations"]
    augment.check_objects(techniques)
    emit("log", message=f"Augmentation: {augment.describe(techniques)}. Resize: {p['resize']}.")
    return loader


def _loss_of(spec: dict[str, Any], device: str) -> Any:
    """The loss of the training, with the class weights the spec asks for.

    Args:
        spec: The checked job spec.
        device: Torch device of the model.

    Returns:
        The loss module, on ``device``.
    """
    p = spec["params"]
    weighting = str(p.get("class_weights", "none"))
    # counting the pixels draws every training mask once: only when the weights use them
    counts = (
        pixel_counts(spec["parts"]["train"], spec["classes"], int(p["image_size"]), str(p["resize"]))
        if weighting != "none"
        else []
    )
    weights = sampling_weights.class_weights(counts, weighting)
    if weights is not None:
        emit(
            "log",
            message="Class weights (inverse pixel frequency, background first): "
            + str([round(w, 2) for w in weights]),
        )
    return loss_functions.build_loss(str(p.get("loss", "cross_entropy")), weights, ignore_index=IGNORE).to(
        device
    )


def _fit_batch(spec: dict[str, Any], model: Any, loop: tuple[Any, ...], device: str, batch: int) -> int:
    """The largest batch up to the one asked for that fits in the GPU memory (then the seed again).

    Args:
        spec: The checked job spec.
        model: The model.
        loop: The optimizer, the precision, the loss and the loader factory of the training images.
        device: Torch device of the model.
        batch: Images per batch asked for.

    Returns:
        The batch that fits.

    Raises:
        run_failures.OutOfMemory: Not even a batch of 2 images fits in the GPU memory.
    """
    optimizer, precision, loss_fn, loader_of = loop
    try_batch = partial(
        options.probe,
        model=model,
        loader_of=loader_of,
        loss_of=partial(batch_loss, device=device, loss_fn=loss_fn),
        precision=precision,
        optimizer=optimizer,
    )
    batch = options.fit_batch(try_batch, batch, emit, 2, torch.cuda.empty_cache)
    seed_everything(int(spec.get("seed", spec["params"]["seed"])), torch)  # the probe drew random numbers
    return batch


def _train_mode(model: Any, spec: dict[str, Any]) -> None:
    """Put the model in training mode; with a frozen backbone, only its head (no batch-norm changes).

    Args:
        model: The model.
        spec: The checked job spec.
    """
    model.train()
    if spec["start"] == "transfer":
        model.eval()  # frozen backbone: no batch-norm statistics changes
        for module in head_modules(model):
            module.train()


def _meta(spec: dict[str, Any]) -> dict[str, Any]:
    """What a checkpoint records about its model.

    Args:
        spec: The checked job spec.

    Returns:
        The classes (background first), model, family, image size, resize policy and normalization.
    """
    return {
        "classes": [BACKGROUND, *spec["classes"]],
        **model_meta(spec),
        "mean": MEAN,
        "std": STD,
    }


def _report_epoch(
    epoch: int, epochs: int, losses: tuple[float, float], scores: dict[str, Any], **rest: Any
) -> None:
    """The ``epoch`` event: the losses and the validation scores of the epoch.

    Args:
        epoch: The epoch (from 1).
        epochs: The epochs asked for.
        losses: The training and validation losses.
        scores: The validation scores (:func:`evaluation`).
        **rest: ``lr``, ``seconds`` and ``best``.
    """
    emit(
        "epoch",
        epoch=epoch,
        checkpoint=True,
        epochs=epochs,
        train_loss=losses[0],
        val_loss=losses[1],
        val_miou=scores["miou"],
        val_dice=scores["dice"],
        val_pixel_accuracy=scores["pixel_accuracy"],
        val_background_iou=scores["background_iou"],
        **rest,
    )


def _results(
    spec: dict[str, Any], best: dict[str, Any], ran: int, model: Any, test: tuple[Any, Any, str]
) -> dict[str, Any]:
    """The results of the training, with the test part evaluated on the best weights; ``results.json``.

    Args:
        spec: The checked job spec.
        best: The best epoch: ``epoch``, ``scores`` and ``val_loss``, and ``images`` and ``cis`` (the
            interval of each mean, #4235) when its images were scored in this process.
        ran: The epochs run.
        model: The model (the best weights are loaded into it for the test part).
        test: The loader factory, the loss and the torch device.

    Returns:
        The results (see :func:`train`).
    """
    p, metric, classes = spec["params"], spec["metric"], spec["classes"]
    out, epochs = Path(spec["output_dir"]), int(p["epochs"])
    results: dict[str, Any] = {
        "metric": metric,
        "best_epoch": best["epoch"],
        "fold_epoch": p.get("fold_epoch", "best"),  # the epoch kept: the best one or the last (#980)
        "epochs_run": ran,
        "stopped_early": ran < epochs,
        "val": {
            "loss": best["val_loss"],
            **best["scores"],
            **{k: best[k] for k in ("images", "cis") if k in best},
        },
        "test": None,
    }
    if spec["parts"].get("test"):
        loader, loss_fn, device = test
        emit("progress", phase="evaluating", epoch=ran, epochs=epochs)
        state = torch.load(out / "best.pt", map_location=device)
        model.load_state_dict(state["state_dict"])
        model.eval()
        images: list[list[list[int]]] = []
        test_loss, matrix = run_epoch(
            model,
            loader(spec["parts"]["test"], None, False),
            device,
            torch,
            loss_fn,
            len(classes) + 1,
            per_image=images,
        )
        results["test"] = {"loss": test_loss, **evaluation(matrix, classes), "images": len(images)}
        add_test_ci(out, results["test"], images, metric)
    (out / "results.json").write_text(json.dumps(results), encoding="utf-8")
    return results


def train(spec: dict[str, Any]) -> dict[str, Any]:
    """Train, keep the best epoch by the selection metric, evaluate the test part.

    Writes ``best.pt``, ``last.pt`` and ``results.json`` to ``output_dir``.

    Args:
        spec: The checked job spec.

    Returns:
        The results: ``metric``, ``best_epoch``, ``epochs_run``, ``stopped_early``, ``val`` and
        ``test`` (``None`` without a test part).

    Raises:
        SpecError: An unknown model or class.
        run_failures.DeviceError: The device the run asked for is not available.
        run_failures.CodedFailure: Nothing to resume from, or the training changed since it stopped.
        run_failures.OutOfMemory: Not even a batch of 2 images fits in the GPU memory.
        augment.AugmentError: A technique the worker cannot apply.
    """
    p, classes, metric = spec["params"], spec["classes"], spec["metric"]
    n_classes = len(classes) + 1
    Path(spec["output_dir"]).mkdir(parents=True, exist_ok=True)
    device, precision = _prepare(spec)
    batch = int(p["batch_size"])
    generator = torch.Generator().manual_seed(int(p["seed"]))
    parts, techniques = spec["parts"], spec["augmentations"]
    # a resumed training goes on with the batch of the interrupted one (no new probe of the GPU)
    resumed = (
        resuming.load_resume(Path(spec["output_dir"]) / "last.pt", str(spec.get("digest") or ""))
        if spec.get("resume")
        else None
    )
    if resumed is not None:
        batch = int(resumed["resume"]["batch"])
    loader = _loader_of(spec, batch, 4 if device.startswith("cuda") else 0, generator)
    train_loader, val_loader = loader(parts["train"], techniques, True), loader(parts["val"], None, False)
    model = build_model(spec, pretrained=spec["start"] != "scratch")
    model.to(device)
    optimizer = make_optimizer(spec, model, torch)
    loss_fn = _loss_of(spec, device)
    if device.startswith("cuda") and resumed is None:  # the largest batch up to the one asked for that fits
        probe = (optimizer, precision, loss_fn, partial(loader, parts["train"], None, False))
        batch = _fit_batch(spec, model, probe, device, batch)
        loader = partial(loader, batch_size=batch)
        train_loader, val_loader = loader(parts["train"], techniques, True), loader(parts["val"], None, False)
    emit("setup", **batch_fields(p, batch))
    accumulate, grad_clip = int(p.get("accumulate", 1)), float(p.get("grad_clip", 0.0))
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
    best_images: list[list[list[int]]] | None = None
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
        _train_mode(model, spec)
        on_step = partial(report_step, epoch, epochs)
        train_loss, _ = run_epoch(model, train_loader, device, torch, loss_fn, n_classes, stepper, on_step)
        model.eval()
        images: list[list[list[int]]] = []  # the matrix of each image, for the intervals (#4235)
        sure = [0.0, 0.0]  # the certainty of the epoch breaks a tie of the selection metric (#4239)
        val_loss, matrix = run_epoch(
            scored, val_loader, device, torch, loss_fn, n_classes, per_image=images, certainty=sure
        )
        scores = evaluation(matrix, classes)
        schedule.end_epoch(scores[metric])
        ran = epoch
        tie = round(sure[0] / sure[1], 5) if sure[1] else None
        before = (best["scores"][metric], best.get("tie")) if best else (None, None)
        improved = scheduling.keeps(scores[metric], before[0], lower, p, (tie, before[1]))
        if improved:
            best, since_best = {"epoch": epoch, "scores": scores, "val_loss": val_loss, "tie": tie}, 0
            best_images = images
            save_checkpoint(Path(spec["output_dir"]) / "best.pt", scored, meta, epoch)
        else:
            since_best += 1
        state = {"epoch": epoch, "best": best, "since_best": since_best, "batch": batch}
        seconds = round(time.monotonic() - started, 2)
        _report_epoch(
            epoch, epochs, (train_loss, val_loss), scores, lr=schedule.lr(), seconds=seconds, best=improved
        )
        # recorded by the server before last.pt moves past it: killed in between, the resume drops it (#4522)
        save_last(spec, model, meta, state, (optimizer, schedule, precision, generator, ema))
        if patience and since_best >= patience:
            emit("log", message=f"Early stopping: no improvement for {patience} epoch(s).")
            break
    if best_images is not None:  # none when the best epoch was before a resume
        best = {**best, "images": len(best_images), "cis": part_intervals(best_images)}
    return _results(spec, best, ran, model, (loader, loss_fn, device))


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
