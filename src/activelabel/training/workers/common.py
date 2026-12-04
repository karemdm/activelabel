"""Helpers shared by the training workers (classification, detection, segmentation, regression, YOLO).

Standalone like the workers: it imports only the standard library, numpy and torch, all at the top of the
module, so it runs in the training environment (which has no ActiveLabel) as a sibling file of the workers.
"""

from __future__ import annotations

import json
import random
import sys
import traceback
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy
import torch

try:
    from activelabel.training.workers import options
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import options  # type: ignore[no-redef]


class SpecError(ValueError):
    """The spec cannot be used (the message is readable)."""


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


def save_checkpoint(path: Path, model: Any, meta: dict[str, Any], epoch: int) -> None:
    """Write the weights of ``model`` with what is needed to rebuild it.

    Args:
        path: the ``.pt`` file.
        model: the network.
        meta: classes, model name, family, image size... saved next to the weights.
        epoch: the epoch the weights come from.
    """
    torch.save({"state_dict": model.state_dict(), **meta, "epoch": epoch}, path)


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
        emit("error", message=str(exc) or type(exc).__name__, **options.coded(exc))
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=results)
    return 0
