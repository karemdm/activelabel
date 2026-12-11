"""Image regression worker (#619, docs/TRAINING.md): ``python regression.py spec.json``.

A regression model predicts one number per target of the project for each image (an age, a count, a
grade). It is a classification network (torchvision or timm, built by ``classification.build_model``) whose
last layer gives one output per target instead of one per class. The targets are normalised with the mean
and standard deviation of the training part (kept in the checkpoint), so targets of very different scales
weigh alike in the loss; the metrics are computed on the real values.

The scores (MAE, RMSE, R², the selection and the test interval) are in ``regression_eval.py``.

Standalone like the other workers: the standard library, numpy, torch, torchvision, PIL and (optional)
timm, all imported at the top, plus the sibling files.

Output: one JSON object per line on stdout (``log``, ``warning``, ``setup``, ``progress``, ``epoch``,
``done``, ``error``). Files written to ``output_dir``: ``best.pt``, ``last.pt``, ``results.json``.
"""

from __future__ import annotations

import json
import math
import os
import sys
import time
from functools import partial
from pathlib import Path
from typing import Any

import torch
from PIL import Image, ImageOps
from torch.utils.data import DataLoader

try:
    from activelabel.training.workers import augment, classification, options
    from activelabel.training.workers.common import SpecError, emit, report_step, run
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import augment  # type: ignore[no-redef]
    import classification  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    from common import SpecError, emit, report_step, run  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting, resuming, sampling_weights, scheduling
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import resuming  # type: ignore[no-redef]
    import sampling_weights  # type: ignore[no-redef]
    import scheduling  # type: ignore[no-redef]

try:
    from activelabel.training.workers.regression_eval import add_test_ci, evaluation, selection_key
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from regression_eval import add_test_ci, evaluation, selection_key  # type: ignore[no-redef]

METRICS = ("rmse", "mae", "r2")
LOSSES = ("mse", "mae", "huber")


# ---------------------------------------------------------------------------
# Spec and targets


def load_spec(path: str | Path) -> dict[str, Any]:
    """Read and check ``spec.json``.

    Args:
        path: Path of the spec file.

    Returns:
        The spec as a dict.

    Raises:
        SpecError: missing keys, another task, an unknown family, start, metric or loss, no images, or a
            fold ``"all"``.
    """
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    for key in ("task", "model", "family", "start", "params", "classes", "parts", "output_dir", "metric"):
        if key not in spec:
            raise SpecError(f"spec.json has no '{key}'.")
    if spec["task"] != "regression":
        raise SpecError(f"This worker trains regression, not {spec['task']}.")
    if spec.get("fold") == "all":
        raise SpecError("Training all folds comes later: choose one fold.")
    if spec["family"] not in ("timm", "torchvision"):
        raise SpecError(f"Unknown model family '{spec['family']}'.")
    if spec["start"] not in ("transfer", "finetune", "scratch"):
        raise SpecError(f"Unknown start '{spec['start']}'.")
    if spec["metric"] not in METRICS:
        raise SpecError(f"The selection metric must be one of: {', '.join(METRICS)}.")
    if str(spec["params"].get("loss", "mse")) not in LOSSES:
        raise SpecError(f"The loss must be one of: {', '.join(LOSSES)}.")
    if not spec["classes"]:
        raise SpecError("A regression model needs at least one target.")
    parts = spec["parts"]
    if not parts.get("train") or not parts.get("val"):
        raise SpecError("Training needs images in the train and validation parts.")
    return dict(spec)


def target_stats(items: list[dict[str, Any]], n: int) -> tuple[list[float], list[float]]:
    """Mean and standard deviation of each target over the images that have a value of it.

    Args:
        items: The images of the training part (``values``: one number or None per target).
        n: Number of targets.

    Returns:
        ``(means, stds)``; a target without values has mean 0, and a target without spread (or without
        values) standard deviation 1, so normalising it never divides by zero.
    """
    means: list[float] = []
    stds: list[float] = []
    for k in range(n):
        found = [float(i["values"][k]) for i in items if i["values"][k] is not None]
        mean = sum(found) / len(found) if found else 0.0
        var = sum((v - mean) ** 2 for v in found) / len(found) if found else 0.0
        means.append(mean)
        stds.append(math.sqrt(var) if var > 0 else 1.0)
    return means, stds


# ---------------------------------------------------------------------------
# Training


class ValueDataset:
    """Map-style dataset of ``{"path", "values"}`` items: the image, its normalised values and their mask."""

    def __init__(
        self, items: list[dict[str, Any]], transform: Any, means: list[float], stds: list[float]
    ) -> None:
        """Keep the items, the transform and the normalisation of the targets.

        Args:
            items: The images of one part (``path``, and ``values`` with one number or None per target).
            transform: The transforms applied to every image.
            means: Mean of each target (training part).
            stds: Standard deviation of each target (training part).
        """
        self.items, self.transform, self.means, self.stds = items, transform, means, stds

    def __len__(self) -> int:
        """Number of images.

        Returns:
            The number of items in the part.
        """
        return len(self.items)

    def __getitem__(self, index: int) -> tuple[Any, Any, Any]:
        """The transformed image, its normalised values (0 where missing) and the mask of the known ones.

        Args:
            index: Position in the part.

        Returns:
            ``(image tensor, values tensor, mask tensor)``.
        """
        item = self.items[index]
        values = item["values"]
        normal = [
            0.0 if v is None else (float(v) - m) / s
            for v, m, s in zip(values, self.means, self.stds, strict=True)
        ]
        mask = [0.0 if v is None else 1.0 for v in values]
        with Image.open(item["path"]) as image:
            upright = ImageOps.exif_transpose(image) or image
            tensor = self.transform(upright.convert("RGB"))
        return tensor, torch.tensor(normal, dtype=torch.float32), torch.tensor(mask, dtype=torch.float32)


class MaskedLoss(torch.nn.Module):
    """MSE, MAE (L1) or Huber loss over the known values only (an image may lack a target)."""

    def __init__(self, name: str, delta: float = 1.0) -> None:
        """Choose the loss.

        Args:
            name: one of :data:`LOSSES`.
            delta: where the Huber loss turns from squared to linear (in standard deviations of the target).

        Raises:
            ValueError: an unknown loss.
        """
        super().__init__()
        if name not in LOSSES:
            raise ValueError(f"Unknown loss '{name}'.")
        self.name, self.delta = name, float(delta)

    def forward(self, output: Any, target: Any, mask: Any) -> Any:
        """The mean loss over the known values of the batch.

        Args:
            output: Predictions, ``(batch, targets)``.
            target: Normalised values, ``(batch, targets)``.
            mask: 1 where the value is known, 0 elsewhere.

        Returns:
            A scalar tensor (0 when no value is known).
        """
        if self.name == "mse":
            each = torch.nn.functional.mse_loss(output, target, reduction="none")
        elif self.name == "mae":
            each = torch.nn.functional.l1_loss(output, target, reduction="none")
        else:
            each = torch.nn.functional.huber_loss(output, target, reduction="none", delta=self.delta)
        return (each * mask).sum() / mask.sum().clamp(min=1.0)


def make_loader(
    items: list[dict[str, Any]],
    transform: Any,
    shuffle: bool,
    stats: tuple[list[float], list[float]],
    batch_size: int,
    workers: int,
    generator: Any,
) -> Any:
    """A data loader over ``items``.

    Args:
        items: the images of one part.
        transform: the transforms applied to every image.
        shuffle: shuffle with ``generator`` (the training part).
        stats: ``(means, stds)`` of the targets (:func:`target_stats`).
        batch_size: images per batch.
        workers: loader processes (0 loads in the main process).
        generator: the seeded random generator used when shuffling.

    Returns:
        A ``DataLoader`` of ``(images, values, mask)`` batches.
    """
    return DataLoader(
        ValueDataset(items, transform, *stats),
        batch_size=batch_size,
        shuffle=shuffle,
        num_workers=workers,
        worker_init_fn=options.seed_worker,
        generator=generator if shuffle else None,
        drop_last=sampling_weights.drop_last_batch(len(items), batch_size, shuffle),
    )


def run_epoch(
    model: Any,
    loader: Any,
    device: str,
    loss_fn: Any,
    stats: tuple[list[float], list[float]],
    stepper: Any = None,
    on_step: Any = None,
) -> tuple[float, list[list[float | None]], list[list[float]]]:
    """One pass over a loader. Trains when ``stepper`` is given.

    Args:
        model: The network.
        loader: Data loader of ``(images, values, mask)`` batches.
        device: Torch device name.
        loss_fn: A :class:`MaskedLoss`.
        stats: ``(means, stds)`` of the targets, to give the values back in their own units.
        stepper: The training steps (``scheduling.Stepper``: optimizer, schedule, mixed precision, gradient
            accumulation); ``None`` evaluates without gradients.
        on_step: Called with ``(step, steps)`` after each batch (optional).

    Returns:
        ``(mean loss per image, real values per image (None where missing), predictions per image)``.
    """
    training = stepper is not None
    amp = stepper.precision if training else scheduling.Precision(False)
    means, stds = stats
    total, count = 0.0, 0
    truth: list[list[float | None]] = []
    predicted: list[list[float]] = []
    with torch.set_grad_enabled(training):
        for step, (images, values, mask) in enumerate(loader, start=1):
            images, values, mask = images.to(device), values.to(device), mask.to(device)
            with amp.autocast(training):
                output = model(images).float()
                loss = loss_fn(output, values, mask)
            if training:
                stepper(loss, step, len(loader))
            total += float(loss.detach()) * len(images)
            count += len(images)
            for row, known, out in zip(values.tolist(), mask.tolist(), output.detach().tolist(), strict=True):
                truth.append(
                    [v * s + m if k else None for v, k, m, s in zip(row, known, means, stds, strict=True)]
                )
                predicted.append([o * s + m for o, m, s in zip(out, means, stds, strict=True)])
            if on_step:
                on_step(step, len(loader))
    return (total / count if count else 0.0), truth, predicted


def batch_loss(model: Any, batch: Any, device: str, loss_fn: Any) -> Any:
    """The loss of one batch of ``(images, values, mask)``, for the GPU memory probe.

    Args:
        model: The network.
        batch: One batch from the data loader.
        device: Torch device name.
        loss_fn: A :class:`MaskedLoss`.

    Returns:
        The loss tensor of the batch.
    """
    images, values, mask = (t.to(device) for t in batch)
    return loss_fn(model(images).float(), values, mask)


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
    classification.seed_everything(int(spec.get("seed", p["seed"])), torch)
    deterministic = bool(p.get("deterministic", False))
    options.make_deterministic(deterministic)
    emit("setup", reproducibility=options.reproducibility(int(spec.get("seed", p["seed"])), deterministic))
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    emit("log", message=f"Device: {device}. {classification.split_folds_note(spec)}")
    use_amp, amp_note = scheduling.amp_enabled(str(p["amp"]), device)
    if amp_note:
        emit("warning", message=amp_note, code="amp_needs_cuda", params={})
    emit("setup", device=device, amp=use_amp)
    return device, scheduling.Precision(use_amp)


def _network(spec: dict[str, Any]) -> tuple[Any, Any, tuple[Any, Any], tuple[Any, Any]]:
    """The network of the training, its head, its normalisation and the transforms of the images.

    Args:
        spec: The checked job spec.

    Returns:
        The model, its head, ``(mean, std)`` and the training and evaluation transforms.

    Raises:
        SpecError: A model or size the worker cannot use.
        ImportError: A timm model was asked for and timm is not installed.
    """
    p = spec["params"]
    size, policy, techniques = int(p["image_size"]), str(p["resize"]), spec["augmentations"]
    emit("log", message=f"Augmentation: {augment.describe(techniques)}. Resize: {policy}.")
    try:
        model, head = classification.build_model(spec, pretrained=spec["start"] != "scratch")
    except classification.SpecError as exc:
        raise SpecError(str(exc)) from exc
    mean, std = classification.normalisation(model)
    train_tf = augment.classification_transform(techniques, size, mean, std, fitting.Fit(size, policy))
    eval_tf = classification.eval_transform(size, policy, mean, std)
    return model, head, (mean, std), (train_tf, eval_tf)


def _targets(spec: dict[str, Any]) -> tuple[tuple[list[float], list[float]], str]:
    """The normalisation of the targets and the score that selects the best epoch, reported.

    Args:
        spec: The checked job spec.

    Returns:
        The means and standard deviations of the targets in the training part, and the selection key.
    """
    targets, metric = spec["classes"], spec["metric"]
    stats = target_stats(spec["parts"]["train"], len(targets))
    key = selection_key(metric, targets)
    if key != metric:
        emit(
            "log",
            message=f"Selection: {key} (the {metric.upper()} of each target divided by its standard "
            "deviation in the training part, averaged), so targets of different units weigh alike.",
        )
    emit(
        "log", message=f"Targets normalised with the training part: means {[round(v, 4) for v in stats[0]]}."
    )
    return stats, key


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
    seed = int(spec.get("seed", spec["params"]["seed"]))
    classification.seed_everything(seed, torch)  # the probe drew random numbers
    return batch


def _report_batch(p: dict[str, Any], batch: int) -> None:
    """The ``setup`` event of the batch, its accumulation, the EMA and the clipping.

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
    )


def _meta(
    spec: dict[str, Any], normalisation: tuple[Any, Any], stats: tuple[list[float], list[float]]
) -> dict[str, Any]:
    """What a checkpoint records about its model.

    Args:
        spec: The checked job spec.
        normalisation: The ``(mean, std)`` of the images.
        stats: The means and standard deviations of the targets.

    Returns:
        The task, targets, model, family, image size, resize policy and both normalisations.
    """
    return {
        "task": "regression",
        "classes": spec["classes"],
        "model": spec["model"],
        "family": spec["family"],
        "image_size": int(spec["params"]["image_size"]),
        "resize": str(spec["params"]["resize"]),
        "mean": normalisation[0],
        "std": normalisation[1],
        "target_mean": stats[0],
        "target_std": stats[1],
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
    path = Path(spec["output_dir"]) / "last.pt"
    classification.save_checkpoint(path, model, {**meta, "resume": resume}, state["epoch"])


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
        val_rmse=scores["rmse"],
        val_mae=scores["mae"],
        val_r2=scores["r2"],
        **rest,
    )


def _results(
    spec: dict[str, Any], best: dict[str, Any], ran: int, model: Any, test: tuple[Any, ...]
) -> dict[str, Any]:
    """The results of the training, with the test part evaluated on the best weights; ``results.json``.

    Args:
        spec: The checked job spec.
        best: The best epoch: ``epoch``, ``scores`` and ``val_loss``.
        ran: The epochs run.
        model: The model (the best weights are loaded into it for the test part).
        test: The loader of the test images (or None), the loss, the target statistics, the selection key
            and the torch device.

    Returns:
        The results (see :func:`train`).
    """
    p, targets, metric = spec["params"], spec["classes"], spec["metric"]
    out, epochs = Path(spec["output_dir"]), int(p["epochs"])
    loader, loss_fn, stats, key, device = test
    results: dict[str, Any] = {
        "metric": metric,
        "selection": key,
        "best_epoch": best["epoch"],
        "fold_epoch": p.get("fold_epoch", "best"),  # the epoch kept: the best one or the last (#980)
        "epochs_run": ran,
        "stopped_early": ran < epochs,
        "val": {"loss": best["val_loss"], **best["scores"], "targets": targets},
        "test": None,
    }
    if loader is not None:
        emit("progress", phase="evaluating", epoch=ran, epochs=epochs)
        state = torch.load(out / "best.pt", map_location=device)
        model.load_state_dict(state["state_dict"])
        model.eval()
        test_loss, truth, predicted = run_epoch(model, loader, device, loss_fn, stats)
        results["test"] = {
            "loss": test_loss,
            **evaluation(truth, predicted, targets, stats[1]),
            "targets": targets,
        }
        add_test_ci(out, results["test"], truth, predicted, stats[1], key)
    (out / "results.json").write_text(json.dumps(results), encoding="utf-8")
    return results


def train(spec: dict[str, Any]) -> dict[str, Any]:
    """Train, keep the best epoch by the selection metric (RMSE and MAE: lowest), evaluate the test part.

    Writes ``best.pt``, ``last.pt`` and ``results.json`` to ``output_dir``.

    Args:
        spec: The checked job spec.

    Returns:
        The results: ``metric``, ``best_epoch``, ``epochs_run``, ``stopped_early``, ``val`` and ``test``
        (``None`` without a test part); each part has ``loss``, ``mae``, ``rmse``, ``r2``, ``per_target``,
        ``points`` and ``targets``.

    Raises:
        SpecError: A model or size the worker cannot use.
        run_failures.DeviceError: The device the run asked for is not available.
        run_failures.CodedFailure: Nothing to resume from, or the training changed since it stopped.
        augment.AugmentError: A technique the worker cannot apply.
        ImportError: A timm model was asked for and timm is not installed.
    """
    p, targets, metric = spec["params"], spec["classes"], spec["metric"]
    lower = bool(spec.get("lower_is_better", metric != "r2"))
    out = Path(spec["output_dir"])
    out.mkdir(parents=True, exist_ok=True)
    device, precision = _prepare(spec)
    batch = int(p["batch_size"])
    model, head, normalisation, (train_tf, eval_tf) = _network(spec)
    parts = spec["parts"]
    stats, key = _targets(spec)
    generator = torch.Generator().manual_seed(int(p["seed"]))
    workers = 4 if device.startswith("cuda") else 0
    resumed = (
        resuming.load_resume(out / "last.pt", str(spec.get("digest") or "")) if spec.get("resume") else None
    )
    if resumed is not None:
        batch = int(resumed["resume"]["batch"])
    loader = partial(make_loader, stats=stats, batch_size=batch, workers=workers, generator=generator)
    train_loader, val_loader = loader(parts["train"], train_tf, True), loader(parts["val"], eval_tf, False)
    model.to(device)
    optimizer = classification.make_optimizer(spec, model, head, torch)
    loss_fn = MaskedLoss(str(p.get("loss", "mse")), float(p.get("huber_delta", 1.0))).to(device)
    if device.startswith("cuda") and resumed is None:  # the largest batch up to the one asked for that fits
        probe = (optimizer, precision, loss_fn, partial(loader, parts["train"], eval_tf, False))
        batch = _fit_batch(spec, model, probe, device, batch)
        loader = partial(loader, batch_size=batch)
        train_loader, val_loader = (
            loader(parts["train"], train_tf, True),
            loader(parts["val"], eval_tf, False),
        )
    _report_batch(p, batch)
    accumulate, grad_clip = int(p.get("accumulate", 1)), float(p.get("grad_clip", 0.0))
    epochs, patience = int(p["epochs"]), int(p["patience"])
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
    meta = _meta(spec, normalisation, stats)
    for epoch in range(ran + 1, epochs + 1):
        started = time.monotonic()
        _train_mode(model, head, spec)
        on_step = partial(report_step, epoch, epochs)
        train_loss, _, _ = run_epoch(model, train_loader, device, loss_fn, stats, stepper, on_step)
        model.eval()
        val_loss, truth, predicted = run_epoch(scored, val_loader, device, loss_fn, stats)
        scores = evaluation(truth, predicted, targets, stats[1])
        schedule.end_epoch(scores[key])
        ran = epoch
        improved = scheduling.keeps(scores[key], best["scores"].get(key) if best else None, lower, p)
        if improved:
            best, since_best = {"epoch": epoch, "scores": scores, "val_loss": val_loss}, 0
            classification.save_checkpoint(out / "best.pt", scored, meta, epoch)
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
    return _results(spec, best, ran, model, (test, loss_fn, stats, key, device))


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
