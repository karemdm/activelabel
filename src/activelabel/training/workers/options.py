"""Training options shared by the workers and the prediction and export processes (docs/TRAINING.md).

The resize policy turns a photo of any shape into the square input of the network, the same way in training,
evaluation, pre-annotation and ONNX export:

- ``stretch``: both sides scaled to the square (the proportions change);
- ``letterbox``: the longer side fits, the rest is filled (the proportions stay, nothing is cut);
- ``center_crop``: the shorter side fits, the center is kept (the proportions stay, the edges are cut).

Each policy is one scale per axis plus a shift (an affine matrix), so boxes, masks and keypoints go into the
network and come back to the photo with the same numbers.

The learning rate follows one schedule per step in every worker (:class:`LrSchedule`): an optional linear
warmup, then ``none``, ``cosine``, ``step``, ``onecycle`` (its own ramp up and down) or ``plateau``
(divided by ten when the selection metric stops improving). Every training step goes through a
:class:`Stepper`, which adds up the gradients of ``accumulate`` batches before each optimizer step (gradient
accumulation, #319): the schedule counts those steps. It can also clip the norm of the gradients and keep a
moving average of the weights (:class:`Ema`, #330), which then is what is evaluated and saved.

The device (:func:`pick_device`) is the one the run asked for (``auto``, ``cpu``, ``cuda:N`` or ``mps``),
checked before anything is trained. Automatic mixed precision (:class:`Precision`) runs the training steps
in float16 on a CUDA GPU (``amp`` ``auto`` or ``on``); on the CPU and on Apple GPUs (MPS) training stays in
float32. On CUDA the batch size is tried first (:func:`fit_batch`): when the GPU runs out of memory the batch
is halved, down to the smallest the model accepts, with a warning.

Every epoch ``last.pt`` also keeps what a resumed training needs (:func:`resume_state`): optimizer, schedule,
gradient scaler, random generators, the best epoch so far and the batch size. A resumed training
(:func:`load_resume`, :func:`restore`) continues from the next epoch as if it had never stopped, provided
the run's spec is the same (its ``digest``).

For a training that can be repeated (#327) the ``deterministic`` option asks PyTorch for deterministic
algorithms (:func:`make_deterministic`), every data loader process seeds ``random`` and numpy from its torch
seed (:func:`seed_worker`), and the worker records the seed and the software it ran with
(:func:`reproducibility`).

Against class imbalance (classification and semantic segmentation) the loss can weigh the classes by the
inverse of their frequency in the training part (:func:`class_weights`, capped) and can be a focal loss, a
soft Dice loss or cross-entropy plus Dice (:func:`build_loss`). The training images can also be drawn so that
rare classes come up more often (:func:`sample_weights`, ``balanced`` or ``repeat_factor``, #328).

Standalone like the workers: it runs in the training environment, which has no ActiveLabel.
"""

from __future__ import annotations

import copy
import os
import platform
import random
import re
from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers.run_failures import DeviceError, OutOfMemory, is_out_of_memory
    from activelabel.training.workers.thread_cap import limit_threads
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from run_failures import DeviceError, OutOfMemory, is_out_of_memory  # type: ignore[no-redef]
    from thread_cap import limit_threads  # type: ignore[no-redef]

try:
    from activelabel.training.workers.scheduling import Precision
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from scheduling import Precision  # type: ignore[no-redef]


def downloads_pretrained(spec: dict[str, Any]) -> bool:
    """Whether a classification or regression network is built with its pretrained weights.

    A resumed training loads every weight from ``last.pt`` right after the network is built, so it builds
    the network without them and downloads nothing (#1931); the network has the same layers either way.

    Args:
        spec: the job spec (``start`` and ``resume``).

    Returns:
        ``True`` for a new run that does not start from scratch.
    """
    return spec["start"] != "scratch" and not spec.get("resume")


def make_deterministic(on: bool) -> None:
    """Ask PyTorch for deterministic algorithms, or let it choose the fastest ones (#327).

    deterministic convolutions (no benchmark), cuBLAS gets the workspace it needs on CUDA, and an operation
    that has no deterministic version warns instead of failing (``warn_only``). On the CPU training is
    already repeatable with the same seed; on a GPU it is slower.
    repeatable with the same seed; on a GPU it is slower.

    Args:
        on: the run's ``deterministic`` option.
    """
    if on:
        os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    torch.use_deterministic_algorithms(on, warn_only=True)
    torch.backends.cudnn.deterministic = on
    torch.backends.cudnn.benchmark = False


def seed_worker(worker_id: int) -> None:
    """Seed ``random`` and numpy in a data loader process from the torch seed the loader gave it (#327).

    The loader derives each process's torch seed from the run's seeded generator, so the augmentations drawn
    with ``random`` or numpy repeat too (PyTorch's own recipe).

    Args:
        worker_id: the index of the loader process (its seed already differs by it).
    """
    seed = torch.initial_seed() % 2**32
    np.random.seed(seed)
    random.seed(seed)


def reproducibility(seed: int, deterministic: bool) -> dict[str, Any]:
    """What a repeated training needs to know about this one: seeds and software (#327).

    Args:
        seed: the run's seed.
        deterministic: whether deterministic algorithms were asked for.

    Returns:
        ``seed``, ``deterministic``, ``loader_seeds``, ``python``, ``platform``, ``torch``, ``cuda`` and
        ``cudnn`` (``None`` without CUDA) and ``numpy``.
    """
    cudnn = torch.backends.cudnn.version() if torch.backends.cudnn.is_available() else None
    return {
        "seed": seed,
        "deterministic": deterministic,
        "loader_seeds": "from the seed, one per loader process",
        "python": platform.python_version(),
        "platform": platform.platform(),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "cudnn": cudnn,
        "numpy": np.__version__,
    }


def pick_device(torch: Any, choice: str = "auto") -> str:
    """The torch device of a choice, with the threads of a CPU worker capped (``thread_cap.limit_threads``).

    Args:
        torch: the torch module.
        choice: ``auto``, ``cpu``, ``cuda`` (the first GPU), ``cuda:N`` or ``mps``.

    Returns:
        The device name (``cpu``, ``mps``, ``cuda`` or ``cuda:N``).

    Raises:
        DeviceError: the device asked for does not exist here, or the choice is not a device.
    """
    device = resolve_device(torch, choice)
    limit_threads(torch, device)
    return device


def resolve_device(torch: Any, choice: str = "auto") -> str:
    """The torch device of a choice: ``auto`` takes CUDA, then MPS (Apple), then the CPU.

    Args:
        torch: the torch module.
        choice: ``auto``, ``cpu``, ``cuda`` (the first GPU), ``cuda:N`` or ``mps``.

    Returns:
        The device name (``cpu``, ``mps``, ``cuda`` or ``cuda:N``).

    Raises:
        DeviceError: the device asked for does not exist here, or the choice is not a device.
    """
    cuda = bool(torch.cuda.is_available())
    mps_backend = getattr(torch.backends, "mps", None)
    mps = bool(mps_backend is not None and mps_backend.is_available())
    if choice in ("", "auto"):
        return "cuda" if cuda else "mps" if mps else "cpu"
    if choice == "cpu":
        return "cpu"
    if choice == "mps":
        if not mps:
            raise DeviceError(
                "The Apple GPU (MPS) is not available on this computer: choose auto or CPU.", device=choice
            )
        return "mps"
    match = re.fullmatch(r"cuda(?::(\d+))?", choice)
    if match is None:
        raise DeviceError(
            f"Unknown device '{choice}': use auto, cpu, cuda:N (a GPU) or mps.",
            "device_invalid",
            device=choice,
        )
    if not cuda:
        raise DeviceError(
            "No CUDA GPU is available to the training environment (no NVIDIA driver, or PyTorch without "
            "CUDA): choose auto or CPU.",
            device=choice,
        )
    index, count = int(match.group(1) or 0), int(torch.cuda.device_count())
    if index >= count:
        raise DeviceError(
            f"GPU {index} does not exist: this computer has {count} (numbered from 0).", device=choice
        )
    return choice


def probe(batch: int, model: Any, loader_of: Any, loss_of: Any, precision: Precision, optimizer: Any) -> None:
    """One forward and backward pass of a first batch, then all put back (weights, statistics, gradients).

    Args:
        batch: the batch size to try.
        model: the network, on its device.
        loader_of: function ``(batch_size=...)`` that gives a data loader of the training images.
        loss_of: function ``(model, batch)`` that gives the loss of one batch.
        precision: the mixed precision of the training.
        optimizer: the optimizer (its gradients are cleared).
    """
    # a deep copy keeps the versions of the layers (``_metadata``) with the tensors: MNASNet refuses to load
    # weights without them
    saved = copy.deepcopy(model.state_dict())
    model.train()
    try:
        first = next(iter(loader_of(batch_size=batch)))
        with precision.autocast():
            loss = loss_of(model, first)
        loss.backward()
    finally:
        optimizer.zero_grad(set_to_none=True)
        model.load_state_dict(saved)


def fit_batch(try_batch: Any, batch: int, emit: Any, smallest: int = 1, clear: Any = None) -> int:
    """The batch size to train with: the one asked for, halved while the GPU runs out of memory.

    Args:
        try_batch: function ``(batch)`` that runs one training step with that batch (see :func:`probe`).
        batch: the batch size asked for.
        emit: function ``(event, **fields)`` that tells the runner (a ``warning`` with the code
            ``batch_halved`` and the params ``from`` and ``to`` per halving).
        smallest: the smallest batch the model accepts.
        clear: function that frees the GPU memory after a failure (``torch.cuda.empty_cache``).

    Returns:
        The batch size that fits.

    Raises:
        OutOfMemory: not even ``smallest`` fits.
        Exception: the memory error itself when ``clear`` fails too (the CUDA context is unusable, so no
            smaller batch can run); the run ends with the ``gpu_out_of_memory`` code.
    """
    while True:
        try:
            try_batch(batch)
            return batch
        except Exception as exc:  # noqa: BLE001 - only running out of memory is handled here
            if not is_out_of_memory(exc):
                raise
            if clear is not None:
                try:
                    clear()
                except Exception:  # noqa: BLE001 - a lost CUDA context: no smaller batch can be tried
                    raise exc from None
            if batch <= smallest:
                raise OutOfMemory(
                    f"Not even a batch of {smallest} image(s) fits in the GPU memory: lower the image size "
                    "or train on the CPU.",
                    smallest=smallest,
                ) from None
            smaller = max(smallest, batch // 2)
            emit(
                "warning",
                message=f"The GPU ran out of memory with a batch of {batch} images: training goes on with "
                f"{smaller}.",
                code="batch_halved",
                params={"from": batch, "to": smaller},
            )
            batch = smaller
