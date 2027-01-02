"""Helpers shared by the training workers (classification, detection, segmentation, regression, YOLO).

Standalone like the workers: it imports only the standard library, numpy and torch, all at the top of the
module, so it runs in the training environment (which has no ActiveLabel) as a sibling file of the workers.
"""

from __future__ import annotations

import json
import os
import random
import sys
import traceback
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy
import torch
from PIL import Image, ImageOps

try:
    from activelabel.training.workers import parent_watch, resuming, run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import parent_watch  # type: ignore[no-redef]
    import resuming  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]


class SpecError(ValueError):
    """The spec cannot be used (the message is readable)."""


def read_spec(path: str | Path) -> dict[str, Any]:
    """Read ``spec.json`` and check what every training worker needs of it.

    Args:
        path: Path of the spec file.

    Returns:
        The spec as a dict; each worker then checks its own task, family and metric.

    Raises:
        SpecError: a missing key, a fold ``"all"``, an unknown start, or no images in the train or validation
            part.
    """
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    for key in ("task", "model", "family", "start", "params", "classes", "parts", "output_dir", "metric"):
        if key not in spec:
            raise SpecError(f"spec.json has no '{key}'.")
    if spec.get("fold") == "all":
        raise SpecError("Training all folds is not supported: choose one fold.")
    if spec["start"] not in ("transfer", "finetune", "scratch"):
        raise SpecError(f"Unknown start '{spec['start']}'.")
    parts = spec["parts"]
    if not parts.get("train") or not parts.get("val"):
        raise SpecError("Training needs images in the train and validation parts.")
    return spec


def fill_rings(
    rings: list[list[list[float]]] | None,
    width: int,
    height: int,
    holes: list[list[list[float]]] | None = None,
) -> Any:
    """``(height, width)`` boolean mask of the pixels whose center lies inside some ring and in no hole.

    Rings use the pixel-edge convention of CVAT and COCO (pixel ``i`` covers ``[i, i + 1]``), so a square with
    edges on 50 and 60 fills 10 x 10 pixels, as pycocotools does (PIL would draw 11 x 11). Each ring is filled
    by the even-odd rule and the rings are joined (a ring inside another is not a hole); the pixels of the
    ``holes`` (the label's own holes, #1663) are then taken out of each ring, except the holes that hold the
    ring (all its pixels in the hole): an island painted in a hole (#4488) or read from a mask (#4513) stays
    filled, less the holes inside it, as the annotator draws it. Points outside the image are clamped to its
    border.

    Args:
        rings: Rings of relative ``[x, y]`` points (``None``, empty and rings under 3 points fill nothing).
        width: Mask width in pixels.
        height: Mask height in pixels.
        holes: Rings of relative ``[x, y]`` points cut out of the filled rings (``None``: no hole).

    Returns:
        The boolean array.
    """
    cut = [_fill([r], width, height) for r in holes or [] if len(r) >= 3]
    if not cut:
        return _fill(rings, width, height)
    mask = numpy.zeros((height, width), dtype=bool)
    for ring in rings or []:
        part = _fill([ring], width, height)
        cutting = [hole for hole in cut if (part & ~hole).any()]  # the holes that do not hold the ring
        mask |= part & ~numpy.logical_or.reduce(cutting) if cutting else part
    return mask


def _fill(rings: list[list[list[float]]] | None, width: int, height: int) -> Any:
    """``(height, width)`` boolean mask of the pixels whose center lies inside some ring (no hole taken out).

    Args:
        rings: Rings of relative ``[x, y]`` points.
        width: Mask width in pixels.
        height: Mask height in pixels.

    Returns:
        The boolean array.
    """
    mask = numpy.zeros((height, width), dtype=bool)
    for ring in rings or []:
        if len(ring) < 3:
            continue
        points = numpy.clip(numpy.asarray([p[:2] for p in ring], dtype=float), 0.0, 1.0) * (width, height)
        x0, y0 = points[:, 0], points[:, 1]
        x1, y1 = numpy.roll(x0, -1), numpy.roll(y0, -1)
        rows = numpy.arange(height) + 0.5
        crosses = (y0[None, :] <= rows[:, None]) != (y1[None, :] <= rows[:, None])
        row, edge = numpy.nonzero(crosses)
        at = x0[edge] + (rows[row] - y0[edge]) * (x1[edge] - x0[edge]) / (y1[edge] - y0[edge])
        # the center col + 0.5 is right of a crossing at x when col >= x - 0.5: the parity flips there
        flips = numpy.zeros((height, width + 1), dtype=numpy.int64)
        numpy.add.at(flips, (row, numpy.clip(numpy.ceil(at - 0.5), 0, width).astype(int)), 1)
        mask |= numpy.cumsum(flips, axis=1)[:, :width] % 2 == 1
    return mask


def emit(event: str, **fields: Any) -> None:
    """Print one event line.

    Args:
        event: Event name (``log``, ``warning``, ``setup``, ``progress``, ``resumed``, ``epoch``, ``done`` or
            ``error``).
        **fields: Extra fields of the JSON object.
    """
    print(json.dumps({"event": event, **fields}), flush=True)


def seed_everything(seed: int, torch: Any) -> None:
    """Seed Python, numpy and torch.

    Args:
        seed: The seed.
        torch: The torch module.
    """
    random.seed(seed)
    numpy.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def report_step(epoch: int, epochs: int, step: int, steps: int) -> None:
    """Tell the runner about the progress of a training epoch (about twenty times per epoch).

    Args:
        epoch: the epoch (from 1).
        epochs: how many epochs the run has.
        step: the batch just done (from 1).
        steps: batches in the epoch.
    """
    if step == steps or step % max(1, steps // 20) == 0:
        emit("progress", phase="training", epoch=epoch, epochs=epochs, step=step, steps=steps)


def batch_fields(p: dict[str, Any], batch: int, sampling: bool = True) -> dict[str, Any]:
    """The batch, accumulation, EMA, clipping and (optionally) sampling of a training (``setup`` event).

    Each worker emits them with its own ``emit``, so a test that replaces the worker's ``emit`` sees them.

    Args:
        p: the training parameters of the spec.
        batch: images per batch.
        sampling: also report the sampling of the images (regression has no sampling to report).

    Returns:
        The fields of the ``setup`` event.
    """
    accumulate = int(p.get("accumulate", 1))
    extra = {"sampling": str(p.get("sampling", "uniform"))} if sampling else {}
    return {
        "batch_size": batch,
        "accumulate": accumulate,
        "effective_batch": batch * accumulate,
        "ema": bool(p.get("ema", False)),
        "grad_clip": float(p.get("grad_clip", 0.0)),
        **extra,
    }


def parts_note(spec: dict[str, Any]) -> str:
    """The images of each part and the fold of a training, the start of its data line in the log.

    Args:
        spec: The job spec (``parts`` and optionally ``fold``, counted from 0).

    Returns:
        ``"Images: train 18, val 9, test 3, fold 1."``; the fold is counted from 1, as the app shows it.
    """
    sizes = ", ".join(f"{k} {len(v)}" for k, v in spec["parts"].items())
    fold = f", fold {int(spec['fold']) + 1}" if spec.get("fold") is not None else ""
    return f"Images: {sizes}{fold}."


def model_meta(spec: dict[str, Any]) -> dict[str, Any]:
    """What every checkpoint records about its model, whatever the task.

    Args:
        spec: The checked job spec (``model``, ``family`` and ``params`` with ``image_size`` and ``resize``).

    Returns:
        The model, its family, the image size and the resize policy.
    """
    p = spec["params"]
    return {
        "model": spec["model"],
        "family": spec["family"],
        "image_size": int(p["image_size"]),
        "resize": str(p["resize"]),
    }


def save_checkpoint(path: Path, model: Any, meta: dict[str, Any], epoch: int) -> None:
    """Write the weights of ``model`` with what is needed to rebuild it.

    The file is written next to ``path`` and then put in its place, so a worker stopped halfway (its server
    gone, #1931) leaves the previous checkpoint whole. A worker whose server is gone stops before replacing
    it: the server could not record the epoch, so the checkpoint must not move past it.

    Args:
        path: the ``.pt`` file.
        model: the network.
        meta: classes, model name, family, image size... saved next to the weights.
        epoch: the epoch the weights come from.
    """
    part = path.with_name(path.name + ".part")
    torch.save({"state_dict": model.state_dict(), **meta, "epoch": epoch}, part)
    parent_watch.stop_if_orphan()
    os.replace(part, path)


def run(
    argv: list[str],
    load_spec: Callable[[str], dict[str, Any]],
    train: Callable[[dict[str, Any]], dict[str, Any]],
) -> int:
    """Entry point of a worker: read the spec, train, and end with a ``done`` or ``error`` event.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.
        load_spec: The worker's spec reader.
        train: The worker's training function.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = load_spec(argv[1])
        results = train(spec)
    except Exception as exc:  # noqa: BLE001 - reported to the runner as an event
        emit("error", message=str(exc) or type(exc).__name__, **run_failures.coded(exc))
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=results)
    return 0


def save_last(
    spec: dict[str, Any], model: Any, meta: dict[str, Any], state: dict[str, Any], loop: tuple[Any, ...]
) -> None:
    """Write ``last.pt``: the weights of the epoch and what a resumed training needs to go on.

    Args:
        spec: The checked job spec.
        model: The model.
        meta: What the checkpoint records about its model.
        state: ``epoch``, ``best``, ``since_best`` and ``batch``.
        loop: Optimizer, schedule, precision, generator and EMA (None without it).
    """
    resume = resuming.resume_state(*loop, **state, digest=str(spec.get("digest") or ""))
    save_checkpoint(Path(spec["output_dir"]) / "last.pt", model, {**meta, "resume": resume}, state["epoch"])


def train_mode(model: Any, head: Any, spec: dict[str, Any]) -> None:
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


def read_image(path: str) -> Any:
    """An image file as RGB, turned as it is shown (EXIF rotation applied, as the labels are).

    Args:
        path: The image file.

    Returns:
        The PIL image in RGB.
    """
    with Image.open(path) as opened:
        return (ImageOps.exif_transpose(opened) or opened).convert("RGB")
