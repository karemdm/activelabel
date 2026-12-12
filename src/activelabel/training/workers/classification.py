"""Image classification worker (docs/TRAINING.md): ``python classification.py spec.json``.

Standalone: it imports only the standard library, numpy, torch, torchvision, PIL and (optional) timm, all at
the top of its modules, so it runs in the training environment (which has no ActiveLabel). The networks are
built in ``classification_model.py`` and the scores computed in ``classification_eval.py``.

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

import torch
from PIL import Image, ImageOps
from torch.utils.data import DataLoader
from torchvision import transforms

try:
    from activelabel.training.workers import augment, imbalance, options
    from activelabel.training.workers.common import (
        SpecError,
        emit,
        report_step,
        run,
        save_checkpoint,
        seed_everything,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import augment  # type: ignore[no-redef]
    import imbalance  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    from common import SpecError, emit, report_step, run, save_checkpoint, seed_everything  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting, loss_functions, resuming, sampling_weights, scheduling
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import loss_functions  # type: ignore[no-redef]
    import resuming  # type: ignore[no-redef]
    import sampling_weights  # type: ignore[no-redef]
    import scheduling  # type: ignore[no-redef]


try:
    from activelabel.training.workers.classification_eval import add_test_ci, evaluation, ratio
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from classification_eval import add_test_ci, evaluation, ratio  # type: ignore[no-redef]

try:
    from activelabel.training.workers.classification_model import (
        MEAN,
        STD,
        build_model,
        make_optimizer,
        normalisation,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from classification_model import MEAN, STD, build_model, make_optimizer, normalisation  # type: ignore[no-redef]

METRICS = ("accuracy", "macro_f1")
ProgressFn = Any


# ---------------------------------------------------------------------------
# Spec and images


def load_spec(path: str | Path) -> dict[str, Any]:
    """Read and check ``spec.json``.

    Args:
        path: Path of the spec file.

    Returns:
        The spec as a dict.

    Raises:
        SpecError: missing keys, an unsupported task, no images or a fold ``"all"``.
    """
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    for key in ("task", "model", "family", "start", "params", "classes", "parts", "output_dir", "metric"):
        if key not in spec:
            raise SpecError(f"spec.json has no '{key}'.")
    if spec["task"] != "classification":
        raise SpecError(f"This worker trains classification, not {spec['task']}.")
    if spec.get("fold") == "all":
        raise SpecError("Training all folds comes later: choose one fold.")
    if spec["family"] not in ("timm", "torchvision"):
        raise SpecError(f"Unknown model family '{spec['family']}'.")
    if spec["start"] not in ("transfer", "finetune", "scratch"):
        raise SpecError(f"Unknown start '{spec['start']}'.")
    if spec["metric"] not in METRICS:
        raise SpecError(f"The selection metric must be one of: {', '.join(METRICS)}.")
    parts = spec["parts"]
    if not parts.get("train") or not parts.get("val"):
        raise SpecError("Training needs images in the train and validation parts.")
    return dict(spec)


def split_folds_note(spec: dict[str, Any]) -> str:
    """One-line description of the data, for the log.

    Args:
        spec: The job spec (``parts``, ``classes`` and optionally ``fold``).

    Returns:
        The sentence with image counts per part, the fold and the number of classes.
    """
    parts = spec["parts"]
    sizes = ", ".join(f"{k} {len(v)}" for k, v in parts.items())
    fold = f", fold {spec['fold']}" if spec.get("fold") is not None else ""
    return f"Images: {sizes}{fold}. Classes: {len(spec['classes'])}."


def label_counts(items: list[dict[str, Any]], n_classes: int) -> list[int]:
    """Images of each class in a part.

    Args:
        items: The images of the part (``label`` each, the class index).
        n_classes: Number of classes.

    Returns:
        One count per class, in class order.
    """
    counts = [0] * n_classes
    for item in items:
        counts[int(item["label"])] += 1
    return counts


class ImageDataset:
    """Map-style dataset of ``{"path", "label"}`` items (works with ``torch.utils.data.DataLoader``)."""

    def __init__(self, items: list[dict[str, Any]], transform: Any) -> None:
        """Keep the items and the transform.

        Args:
            items: The images of one part (``path`` and ``label`` each).
            transform: The transforms applied to every image.
        """
        self.items = items
        self.transform = transform

    def __len__(self) -> int:
        """Number of images.

        Returns:
            The number of items in the part.
        """
        return len(self.items)

    def __getitem__(self, index: int) -> tuple[Any, int]:
        """The transformed image and class index at ``index``.

        Args:
            index: Position in the part.

        Returns:
            ``(image tensor, class index)``.
        """
        item = self.items[index]
        with Image.open(item["path"]) as image:
            # labels are drawn on the photo as shown (EXIF rotation applied)
            upright = ImageOps.exif_transpose(image) or image
            return self.transform(upright.convert("RGB")), int(item["label"])


# ---------------------------------------------------------------------------
# Training


def eval_transform(size: int, policy: str, mean: Any = MEAN, std: Any = STD) -> Any:
    """Transform of validation, test and pre-annotated images: the resize policy, then normalisation.

    Args:
        size: Side of the square input.
        policy: The resize policy (one of ``fitting.RESIZE_POLICIES``).
        mean: Per-channel mean the network's weights were trained with.
        std: Per-channel standard deviation the network's weights were trained with.

    Returns:
        The composed transform (PIL image in, normalised tensor out).
    """
    return transforms.Compose(
        [fitting.Fit(size, policy), transforms.ToTensor(), transforms.Normalize(tuple(mean), tuple(std))]
    )


def run_epoch(
    model: Any,
    loader: Any,
    device: str,
    torch: Any,
    loss_fn: Any,
    stepper: Any = None,
    on_step: ProgressFn = None,
    mixes: list[tuple[str, float]] | None = None,
) -> tuple[float, list[int], list[int]]:
    """One pass over a loader. Trains when ``stepper`` is given.

    Args:
        model: The network.
        loader: Data loader of ``(images, labels)`` batches.
        device: Torch device name.
        torch: The torch module.
        loss_fn: Loss function ``(output, labels)``.
        stepper: The training steps (``scheduling.Stepper``: optimizer, schedule, mixed precision, gradient
            accumulation); ``None`` evaluates without gradients.
        on_step: Called with ``(step, steps)`` after each batch (optional).
        mixes: Mixup/cutmix ``(name, alpha)`` pairs for training batches (``augment.mix_settings``).

    Returns:
        ``(mean loss per image, true class indices, predicted class indices)``.

    Raises:
        RuntimeError: A training loss is not finite.
    """
    training = stepper is not None
    amp = stepper.precision if training else scheduling.Precision(False)
    total, count = 0.0, 0
    truth: list[int] = []
    predicted: list[int] = []
    with torch.set_grad_enabled(training):
        for step, (images, labels) in enumerate(loader, start=1):
            images, labels = images.to(device), labels.to(device)
            with amp.autocast(training):
                if training and mixes:
                    images, order, lam = augment.mix_batch(images, mixes)
                    output = model(images)
                    loss = lam * loss_fn(output, labels) + (1.0 - lam) * loss_fn(output, labels[order])
                else:
                    output = model(images)
                    loss = loss_fn(output, labels)
            if training:
                stepper(loss, step, len(loader))
            total += float(loss) * len(labels)
            count += len(labels)
            truth += labels.tolist()
            predicted += output.argmax(1).tolist()
            if on_step:
                on_step(step, len(loader))
    return ratio(total, count), truth, predicted


def batch_loss(model: Any, batch: Any, device: str, loss_fn: Any) -> Any:
    """Loss of one ``(images, labels)`` batch (used to find the batch size that fits the GPU).

    Args:
        model: The network.
        batch: ``(images, labels)`` tensors.
        device: Torch device name.
        loss_fn: Loss function ``(output, labels)``.

    Returns:
        The loss tensor.
    """
    images, labels = batch
    return loss_fn(model(images.to(device)), labels.to(device))


def make_loader(
    items: list[dict[str, Any]],
    transform: Any,
    shuffle: bool,
    batch_size: int,
    workers: int,
    generator: Any,
    weights: list[float] | None = None,
) -> Any:
    """A data loader over ``items``.

    Args:
        items: the images of one part (``path`` and class index each).
        transform: the transforms applied to every image.
        shuffle: shuffle with ``generator`` (the training part).
        batch_size: images per batch.
        workers: loader processes (0 loads in the main process).
        generator: the seeded random generator used when shuffling.
        weights: how often each image is drawn (``sampling_weights.sample_weights``); only for the shuffled
            training part, ``None`` shuffles every image once.

    Returns:
        A ``DataLoader``.
    """
    sampler = sampling_weights.weighted_sampler(weights, generator) if shuffle and weights else None
    return DataLoader(
        ImageDataset(items, transform),
        batch_size=batch_size,
        shuffle=shuffle and sampler is None,
        sampler=sampler,
        num_workers=workers,
        worker_init_fn=options.seed_worker,
        generator=generator if shuffle else None,
        drop_last=sampling_weights.drop_last_batch(len(items), batch_size, shuffle),
    )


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
    emit("log", message=f"Device: {device}. {split_folds_note(spec)}")
    use_amp, amp_note = scheduling.amp_enabled(str(p["amp"]), device)
    if amp_note:
        emit("warning", message=amp_note, code="amp_needs_cuda", params={})
    emit("setup", device=device, amp=use_amp)
    return device, scheduling.Precision(use_amp)


def _loader_of(spec: dict[str, Any], batch: int, workers: int, generator: Any) -> Any:
    """The loader factory of the training: ``loader(items, transform, train)`` with the spec's sampling.

    Args:
        spec: The checked job spec.
        batch: Images per batch.
        workers: Loader worker processes.
        generator: The random generator of the shuffling and the augmentations.

    Returns:
        :func:`make_loader` with everything but the images, the transform and the training flag set.
    """
    p = spec["params"]
    sampling = str(p.get("sampling", "uniform"))
    draws = sampling_weights.sample_weights([[item["label"]] for item in spec["parts"]["train"]], sampling)
    emit("log", message=sampling_weights.describe_sampling(sampling, draws))
    imbalance.warn(p, emit)  # balanced sampling and inverse class weights together favour rare classes twice
    return partial(make_loader, batch_size=batch, workers=workers, generator=generator, weights=draws)


def _loss_of(spec: dict[str, Any], device: str) -> Any:
    """The loss of the training, with the class weights, the label smoothing and the focal gamma asked for.

    Args:
        spec: The checked job spec.
        device: Torch device of the model.

    Returns:
        The loss module, on ``device``.
    """
    p = spec["params"]
    counts = label_counts(spec["parts"]["train"], len(spec["classes"]))
    weights = sampling_weights.class_weights(counts, str(p.get("class_weights", "none")))
    if weights is not None:
        emit("log", message=f"Class weights (inverse frequency): {[round(w, 2) for w in weights]}.")
    return loss_functions.build_loss(
        str(p.get("loss", "cross_entropy")),
        weights,
        float(p.get("label_smoothing", 0.0)),
        float(p.get("focal_gamma", 2.0)),
    ).to(device)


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
        run_failures.OutOfMemory: Not even a batch of 1 image fits in the GPU memory.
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
    batch = options.fit_batch(try_batch, batch, emit, 1, torch.cuda.empty_cache)
    seed_everything(int(spec.get("seed", spec["params"]["seed"])), torch)  # the probe drew random numbers
    return batch


def _report_batch(p: dict[str, Any], batch: int) -> None:
    """The ``setup`` event of the batch, its accumulation, the EMA, the clipping and the sampling.

    Args:
        p: The training parameters of the spec.
        batch: Images per batch.
    """
    accumulate = int(p.get("accumulate", 1))
    emit(
        "setup",
        batch_size=batch,
        accumulate=accumulate,
        effective_batch=batch * accumulate,
        ema=bool(p.get("ema", False)),
        grad_clip=float(p.get("grad_clip", 0.0)),
        sampling=str(p.get("sampling", "uniform")),
    )


def _train_mode(model: Any, head: Any, spec: dict[str, Any]) -> None:
    """Put the model in training mode; with a frozen backbone, only its head.

    Args:
        model: The model.
        head: Its last layer.
        spec: The checked job spec.
    """
    model.train()
    if spec["start"] == "transfer":
        model.eval()  # frozen backbone: no batch-norm statistics or dropout changes
        head.train()


def _meta(spec: dict[str, Any], normalised: tuple[Any, Any]) -> dict[str, Any]:
    """What a checkpoint records about its model.

    Args:
        spec: The checked job spec.
        normalised: The ``(mean, std)`` of the images.

    Returns:
        The classes, model, family, image size, resize policy and normalisation.
    """
    return {
        "classes": spec["classes"],
        "model": spec["model"],
        "family": spec["family"],
        "image_size": int(spec["params"]["image_size"]),
        "resize": str(spec["params"]["resize"]),
        "mean": normalised[0],
        "std": normalised[1],
    }


def _save_last(
    spec: dict[str, Any], model: Any, meta: dict[str, Any], state: dict[str, Any], loop: tuple[Any, ...]
) -> None:
    """Write ``last.pt``: the weights of the epoch and what a resumed training needs to go on.

    Args:
        spec: The checked job spec.
        model: The model.
        meta: What the checkpoint records about its model (:func:`_meta`).
        state: ``epoch``, ``best``, ``since_best`` and ``batch``.
        loop: Optimizer, schedule, precision, generator and EMA (None without it).
    """
    resume = resuming.resume_state(*loop, **state, digest=str(spec.get("digest") or ""))
    save_checkpoint(Path(spec["output_dir"]) / "last.pt", model, {**meta, "resume": resume}, state["epoch"])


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
        val_accuracy=scores["accuracy"],
        val_macro_f1=scores["macro_f1"],
        **rest,
    )


def _results(
    spec: dict[str, Any], best: dict[str, Any], ran: int, model: Any, test: tuple[Any, Any, str]
) -> dict[str, Any]:
    """The results of the training, with the test part evaluated on the best weights; ``results.json``.

    Args:
        spec: The checked job spec.
        best: The best epoch: ``epoch``, ``scores`` and ``val_loss``.
        ran: The epochs run.
        model: The model (the best weights are loaded into it for the test part).
        test: The loader of the test images (or None), the loss and the torch device.

    Returns:
        The results (see :func:`train`).
    """
    p, classes, metric = spec["params"], spec["classes"], spec["metric"]
    out, epochs = Path(spec["output_dir"]), int(p["epochs"])
    results: dict[str, Any] = {
        "metric": metric,
        "best_epoch": best["epoch"],
        "fold_epoch": p.get("fold_epoch", "best"),  # the epoch kept: the best one or the last (#980)
        "epochs_run": ran,
        "stopped_early": ran < epochs,
        "val": {
            "loss": best["val_loss"],
            **{k: best["scores"][k] for k in ("accuracy", "macro_f1", "per_class", "confusion_matrix")},
            "classes": classes,
        },
        "test": None,
    }
    loader, loss_fn, device = test
    if loader is not None:
        emit("progress", phase="evaluating", epoch=ran, epochs=epochs)
        state = torch.load(out / "best.pt", map_location=device)
        model.load_state_dict(state["state_dict"])
        model.eval()
        test_loss, truth, predicted = run_epoch(model, loader, device, torch, loss_fn)
        results["test"] = {"loss": test_loss, **evaluation(truth, predicted, classes)}
        add_test_ci(out, results["test"], truth, predicted, metric)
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
        SpecError: A model or size the worker cannot use.
        run_failures.DeviceError: The device the run asked for is not available.
        run_failures.CodedFailure: Nothing to resume from, or the training changed since it stopped.
        run_failures.OutOfMemory: Not even a batch of 1 image fits in the GPU memory.
        augment.AugmentError: A technique the worker cannot apply.
        ImportError: A timm model was asked for and timm is not installed.
    """
    p, classes, metric = spec["params"], spec["classes"], spec["metric"]
    out = Path(spec["output_dir"])
    out.mkdir(parents=True, exist_ok=True)
    device, precision = _prepare(spec)
    size, batch, policy = int(p["image_size"]), int(p["batch_size"]), str(p["resize"])
    techniques = spec["augmentations"]
    emit("log", message=f"Augmentation: {augment.describe(techniques)}. Resize: {policy}.")
    model, head = build_model(spec, pretrained=spec["start"] != "scratch")
    mean, std = normalisation(model)
    train_tf = augment.classification_transform(techniques, size, mean, std, fitting.Fit(size, policy))
    mixes = augment.mix_settings(techniques)
    eval_tf = eval_transform(size, policy, mean, std)
    generator = torch.Generator().manual_seed(int(p["seed"]))
    parts = spec["parts"]
    # a resumed training goes on with the batch of the interrupted one (no new probe of the GPU)
    resumed = (
        resuming.load_resume(out / "last.pt", str(spec.get("digest") or "")) if spec.get("resume") else None
    )
    if resumed is not None:
        batch = int(resumed["resume"]["batch"])
    loader = _loader_of(spec, batch, 4 if device.startswith("cuda") else 0, generator)
    train_loader, val_loader = loader(parts["train"], train_tf, True), loader(parts["val"], eval_tf, False)
    model.to(device)
    optimizer = make_optimizer(spec, model, head, torch)
    loss_fn = _loss_of(spec, device)
    if device.startswith("cuda") and resumed is None:  # the largest batch up to the one asked for that fits
        probe = (optimizer, precision, loss_fn, partial(loader, parts["train"], eval_tf, False))
        batch = _fit_batch(spec, model, probe, device, batch)
        loader = partial(loader, batch_size=batch)
        train_loader = loader(parts["train"], train_tf, True)
        val_loader = loader(parts["val"], eval_tf, False)
    _report_batch(p, batch)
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
    since_best, ran = 0, 0
    if resumed is not None:
        model.load_state_dict(resumed["state_dict"])
        loop = resuming.restore(resumed["resume"], optimizer, schedule, precision, generator, ema)
        best, since_best, ran = loop["best"], int(loop["since_best"]), int(loop["epoch"])
        emit("resumed", epoch=ran)
        emit("log", message=f"Resumed after epoch {ran} of {epochs}.")
    meta = _meta(spec, (mean, std))
    for epoch in range(ran + 1, epochs + 1):
        started = time.monotonic()
        _train_mode(model, head, spec)
        on_step = partial(report_step, epoch, epochs)
        train_loss, _, _ = run_epoch(model, train_loader, device, torch, loss_fn, stepper, on_step, mixes)
        model.eval()
        val_loss, truth, predicted = run_epoch(scored, val_loader, device, torch, loss_fn)
        scores = evaluation(truth, predicted, classes)
        schedule.end_epoch(scores[metric])
        ran = epoch
        improved = scheduling.keeps(scores[metric], best["scores"][metric] if best else None, lower, p)
        if improved:
            best, since_best = {"epoch": epoch, "scores": scores, "val_loss": val_loss}, 0
            save_checkpoint(out / "best.pt", scored, meta, epoch)
        else:
            since_best += 1
        state = {"epoch": epoch, "best": best, "since_best": since_best, "batch": batch}
        _save_last(spec, model, meta, state, (optimizer, schedule, precision, generator, ema))
        seconds = round(time.monotonic() - started, 2)
        _report_epoch(
            epoch, epochs, (train_loss, val_loss), scores, lr=schedule.lr(), seconds=seconds, best=improved
        )
        if patience and since_best >= patience:
            emit("log", message=f"Early stopping: no improvement for {patience} epoch(s).")
            break
    test = loader(parts["test"], eval_tf, False) if parts.get("test") else None
    return _results(spec, best, ran, model, (test, loss_fn, device))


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
    sys.exit(main(sys.argv))
