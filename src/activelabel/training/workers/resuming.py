"""Saving and loading the state of a run so that a stopped training resumes."""

from __future__ import annotations

import random
from pathlib import Path
from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers.run_failures import CodedFailure
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from run_failures import CodedFailure  # type: ignore[no-redef]

try:
    from activelabel.training.workers.safe_load import load_checkpoint
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from safe_load import load_checkpoint  # type: ignore[no-redef]

try:
    from activelabel.training.workers.scheduling import Ema, LrSchedule, Precision
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from scheduling import Ema, LrSchedule, Precision  # type: ignore[no-redef]


def resume_state(
    optimizer: Any,
    schedule: LrSchedule,
    precision: Precision,
    generator: Any,
    ema: Ema | None = None,
    **loop: Any,
) -> dict[str, Any]:
    """What a resumed training needs besides the weights, saved in ``last.pt`` every epoch.

    Args:
        optimizer: the optimizer.
        schedule: the learning rate schedule.
        precision: the mixed precision (its gradient scaler, if any).
        generator: the torch generator that shuffles the training images.
        ema: the moving average of the weights, if the training keeps one.
        **loop: the state of the epoch loop: ``epoch``, ``best``, ``since_best``, ``batch`` and ``digest``.

    Returns:
        The state, with every random generator (and the moving average, ``None`` without one).
    """
    return {
        "ema": ema.state_dict() if ema is not None else None,
        "optimizer": optimizer.state_dict(),
        "schedule": schedule.state_dict(),
        "scaler": precision.scaler.state_dict() if precision.scaler is not None else None,
        "generator": generator.get_state(),
        "random": random.getstate(),
        "numpy": np.random.get_state(),
        "torch": torch.get_rng_state(),
        "cuda": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else None,
        **loop,
    }


def load_resume(path: Path, digest: str) -> dict[str, Any]:
    """The ``last.pt`` of an interrupted training, checked against the spec of the resumed one.

    Args:
        path: the ``last.pt`` file.
        digest: the ``digest`` of the spec (what defines the training).

    Returns:
        The checkpoint (``state_dict`` and ``resume``).

    Raises:
        CodedFailure: no checkpoint to resume from (``resume_no_checkpoint``), or the training changed since
            (``resume_config_changed``).
        ValueError: the file names code that is not allowed (see :mod:`safe_load`).
    """
    if not path.exists():
        raise CodedFailure("This run has no checkpoint to resume from.", "resume_no_checkpoint")
    checkpoint = load_checkpoint(path)  # never weights_only=False: a file of a package must not run code
    state = checkpoint.get("resume")
    if not isinstance(state, dict):
        raise CodedFailure("This run has no checkpoint to resume from.", "resume_no_checkpoint")
    if state.get("digest") != digest:
        raise CodedFailure(
            "The configuration or the data of this run changed since it stopped: start a new run.",
            "resume_config_changed",
        )
    return dict(checkpoint)


def restore(
    state: dict[str, Any],
    optimizer: Any,
    schedule: LrSchedule,
    precision: Precision,
    generator: Any,
    ema: Ema | None = None,
) -> dict[str, Any]:
    """Put an optimizer, schedule, scaler and every random generator back where :func:`resume_state` saw them.

    Args:
        state: the ``resume`` entry of ``last.pt``.
        optimizer: the optimizer, built as in the interrupted training.
        schedule: the learning rate schedule, built likewise.
        precision: the mixed precision of the training.
        generator: the torch generator that shuffles the training images.
        ema: the moving average of the weights, when the training keeps one (``last.pt`` of a training
            without one has none to restore).

    Returns:
        The state of the epoch loop: ``epoch``, ``best``, ``since_best`` and ``batch``.
    """
    optimizer.load_state_dict(state["optimizer"])
    schedule.load_state_dict(state["schedule"])
    if precision.scaler is not None and state.get("scaler"):
        precision.scaler.load_state_dict(state["scaler"])
    generator.set_state(state["generator"])
    if ema is not None and state.get("ema"):
        ema.load_state_dict(state["ema"])
    random.setstate(state["random"])
    np.random.set_state(state["numpy"])
    torch.set_rng_state(state["torch"])
    if state.get("cuda") is not None and torch.cuda.is_available():
        torch.cuda.set_rng_state_all(state["cuda"])
    return {k: state[k] for k in ("epoch", "best", "since_best", "batch")}


def epochs_left(ran: int, since_best: int, patience: int, epochs: int) -> range:
    """The epochs a training still has to run, none when it had already stopped early (#4309).

    A training cut after its early stopping but before ``results.json`` (during the test evaluation) resumes
    with ``since_best`` at the patience: it goes straight to the results instead of training one more epoch.

    Args:
        ran: the epochs already run.
        since_best: the epochs run since the best one.
        patience: the epochs without improvement that stop the training (0: it never stops early).
        epochs: the epochs asked for.

    Returns:
        The epoch numbers left, from ``ran + 1``.
    """
    if patience and since_best >= patience:
        return range(0)
    return range(ran + 1, epochs + 1)
