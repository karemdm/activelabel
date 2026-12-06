"""Training options shared by the workers and the prediction and export processes (docs/TRAINING.md).

The resize policy turns a photo of any shape into the square input of the network, the same way in training,
evaluation, pre-annotation and ONNX export:

- ``stretch``: both sides scaled to the square (the proportions change);
- ``letterbox``: the longer side fits, the rest is filled (the proportions stay, nothing is cut);
- ``center_crop``: the shorter side fits, the centre is kept (the proportions stay, the edges are cut).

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

import contextlib
import copy
import math
import os
import platform
import random
import re
import socket
import urllib.error
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image
from torch.utils.data import WeightedRandomSampler

try:
    from activelabel.training.workers import augment
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    import augment  # type: ignore[no-redef]

Array = Any
RESIZE_POLICIES = ("stretch", "letterbox", "center_crop")
#: Policy of a saved model that does not record one: classification and segmentation always stretched.
LEGACY_RESIZE = "stretch"
#: Colour of the bands a letterbox adds (the ImageNet mean, so it is about zero after normalisation).
FILL = (124, 116, 104)
SCHEDULERS = ("none", "cosine", "step", "onecycle", "plateau")
WARMUP_START = 0.001  # share of the learning rate at the first warmup step
ONECYCLE_PEAK = 0.3  # share of the steps that one-cycle spends going up
ONECYCLE_LOW = 1 / 25  # one-cycle starts at this share of the learning rate...
ONECYCLE_END = 1 / 25e4  # ...and ends at this one (the PyTorch defaults)
PLATEAU_PATIENCE = 2  # epochs without improvement before plateau lowers the rate
PLATEAU_FACTOR = 0.1
AMP_CHOICES = ("auto", "on", "off")
CLASS_WEIGHT_CHOICES = ("none", "inverse")
WEIGHT_CAP = 10.0  # the heaviest class weighs at most this many times the lightest one
DICE_SMOOTH = 1.0
#: Highest decay of the moving average of the weights (#330); the first updates use a lower one.
EMA_DECAY = 0.999
#: How the training images are drawn (#328): each once per epoch, by class, or by repeat factor.
SAMPLING_CHOICES = ("uniform", "balanced", "repeat_factor")
#: Repeat factor sampling: a class in fewer than this share of the training images is repeated (LVIS).
REPEAT_THRESHOLD = 0.1


class CodedFailure(Exception):
    """A failure the interface can translate: a readable message plus a ``code`` and its ``params``.

    The code is a key ``error.<code>`` of ActiveLabel's translations; the worker sends it in its ``error``
    event (see :func:`coded`).
    """

    code = "training_failed"

    def __init__(self, message: str, code: str = "", **params: Any) -> None:
        """Keep the message, the code and its parameters.

        Args:
            message: the readable (English) message.
            code: the translation code; the class default when empty.
            **params: values the translated text names (for example ``device``).
        """
        super().__init__(message)
        self.code = code or type(self).code
        self.params = params


class DeviceError(CodedFailure, ValueError):
    """The device asked for is not available to the training environment (the message is readable)."""

    code = "device_unavailable"


class SingleImageBatch(CodedFailure, ValueError):
    """Batch norm got a batch of one image in training (the training part is too small for the batch)."""

    code = "single_image_batch"


#: Start of PyTorch's message when batch norm gets one value per channel in training mode.
SINGLE_VALUE_MESSAGE = "Expected more than 1 value per channel"


class OutOfMemory(CodedFailure, RuntimeError):
    """Not even the smallest batch fits in the GPU memory (the message is readable)."""

    code = "out_of_memory"


#: Code of a failure to download the pretrained weights (no internet, the server refused): the same in every
#: training of a grid, which then stops (#732).
DOWNLOAD_FAILED = "weights_download_failed"
#: Class names of the network errors of the download libraries (requests, huggingface_hub), which this module
#: does not import.
NETWORK_ERROR_NAMES = ("ConnectionError", "ConnectTimeout", "ReadTimeout", "LocalEntryNotFoundError")


def network_failure(exc: BaseException) -> bool:
    """Whether a failure comes from the network: the error itself or one it was raised from or during.

    Args:
        exc: the error that stopped the process.

    Returns:
        True for a URL, connection, timeout or name resolution error (of the standard library or of a
        download library), anywhere in the chain of causes.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, urllib.error.URLError | ConnectionError | TimeoutError | socket.gaierror):
            return True
        if type(current).__name__ in NETWORK_ERROR_NAMES:
            return True
        current = current.__cause__ or current.__context__
    return False


#: Code of a failure on a path longer than Windows takes (#991).
PATH_TOO_LONG = "path_too_long"
#: Windows errors of a long path: ``ERROR_FILENAME_EXCED_RANGE`` always, ``ERROR_PATH_NOT_FOUND`` when the
#: path it names is past the limit of a folder path (248 characters).
LONG_PATH_ERROR, PATH_NOT_FOUND_ERROR, LONGEST_FOLDER_PATH = 206, 3, 247


def long_path_failure(exc: BaseException) -> bool:
    """Whether a failure comes from Windows refusing a path as too long, in the error or its causes.

    Args:
        exc: the error that stopped the process.

    Returns:
        True for ``WinError 206``, or ``WinError 3`` on a path longer than a folder path can be.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        code = getattr(current, "winerror", None)
        if code == LONG_PATH_ERROR:
            return True
        if (
            code == PATH_NOT_FOUND_ERROR
            and len(str(getattr(current, "filename", "") or "")) > LONGEST_FOLDER_PATH
        ):
            return True
        current = current.__cause__ or current.__context__
    return False


def coded(exc: BaseException) -> dict[str, Any]:
    """The ``code`` and ``params`` fields of an ``error`` event for a failure.

    Args:
        exc: the error that stopped the process.

    Returns:
        ``{"code", "params"}`` for a :class:`CodedFailure`, ``single_image_batch`` for batch norm given a
        batch of one image (#998), ``path_too_long`` for a path Windows refuses as too long
        (:func:`long_path_failure`), ``{"code": "weights_download_failed"}`` for a network failure
        (:func:`network_failure`), else an empty dict (the message alone).
    """
    if isinstance(exc, CodedFailure):
        return {"code": exc.code, "params": dict(exc.params)}
    if isinstance(exc, ValueError) and SINGLE_VALUE_MESSAGE in str(exc):
        return {"code": SingleImageBatch.code, "params": {}}
    if long_path_failure(exc):
        return {"code": PATH_TOO_LONG, "params": {}}
    if network_failure(exc):
        return {"code": DOWNLOAD_FAILED, "params": {}}
    return {}


def fit_layout(width: int, height: int, size: int, policy: str) -> tuple[int, int, int, int]:
    """Where a ``width`` x ``height`` photo goes in the ``size`` x ``size`` input.

    Args:
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.

    Returns:
        ``(scaled width, scaled height, left, top)``: the photo is scaled to that size and its top-left corner
        put at ``(left, top)`` (negative with ``center_crop``: that part is cut).

    Raises:
        ValueError: an unknown policy.
    """
    if policy == "stretch":
        return size, size, 0, 0
    if policy not in RESIZE_POLICIES:
        raise ValueError(f"Unknown resize policy '{policy}': use one of {', '.join(RESIZE_POLICIES)}.")
    side = max(width, height) if policy == "letterbox" else min(width, height)
    scale = size / side
    new_w, new_h = max(1, round(width * scale)), max(1, round(height * scale))
    return new_w, new_h, (size - new_w) // 2, (size - new_h) // 2


def fit_matrix(width: int, height: int, size: int, policy: str) -> Array:
    """Affine matrix from photo pixels to input pixels (see :func:`fit_layout`).

    Args:
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.

    Returns:
        The 3 x 3 matrix.
    """
    new_w, new_h, left, top = fit_layout(width, height, size, policy)
    return np.array([[new_w / width, 0.0, float(left)], [0.0, new_h / height, float(top)], [0.0, 0.0, 1.0]])


def fit_image(
    image: Any, size: int, policy: str, resample: Any = Image.Resampling.BILINEAR, fill: Any = FILL
) -> Any:
    """A PIL image turned into the ``size`` x ``size`` input by ``policy``.

    Args:
        image: PIL image (a photo, or a class mask with ``NEAREST`` resampling).
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.
        resample: PIL resampling filter.
        fill: value of the letterbox bands.

    Returns:
        The square image.
    """
    new_w, new_h, left, top = fit_layout(image.width, image.height, size, policy)
    scaled = image.resize((new_w, new_h), resample)
    if (new_w, new_h, left, top) == (size, size, 0, 0):
        return scaled
    canvas = Image.new(image.mode, (size, size), fill)
    canvas.paste(scaled, (left, top))
    return canvas


def fit_target(target: dict[str, Array], width: int, height: int, size: int, policy: str) -> dict[str, Array]:
    """A detection target in photo pixels moved into the input (objects cut away by a crop are dropped).

    Args:
        target: ``boxes`` (N, 4), ``labels`` (N,) and maybe ``masks`` (N, H, W) or ``keypoints`` (N, K, 3).
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.

    Returns:
        The target in input pixels, of the same keys.
    """
    return augment.move_target(target, fit_matrix(width, height, size, policy), size, size, [])


def unfit_boxes(boxes: Array, width: int, height: int, size: int, policy: str) -> Array:
    """Boxes ``(N, 4)`` xyxy in input pixels taken back to the photo (clipped to it).

    Args:
        boxes: boxes in input pixels.
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.

    Returns:
        The boxes in photo pixels (float32), one per input box.
    """
    inverse = np.linalg.inv(fit_matrix(width, height, size, policy))
    moved, _ = augment.move_boxes(boxes, inverse, width, height)
    return moved


def unfit_points(points: Array, width: int, height: int, size: int, policy: str) -> Array:
    """Keypoints ``(N, K, 2 or 3)`` in input pixels taken back to the photo (the visibility is kept).

    Args:
        points: points in input pixels; a third value per point is kept as it is.
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.

    Returns:
        The points in photo pixels (float64), of the same shape.
    """
    out = np.array(points, dtype=np.float64, copy=True)
    if not out.size:
        return out
    inverse = np.linalg.inv(fit_matrix(width, height, size, policy))
    flat = augment.move_points(out[..., :2].reshape(-1, 2), inverse)
    out[..., :2] = flat.reshape(*out.shape[:-1], 2)
    return out


def unfit_map(
    maps: Any, width: int, height: int, size: int, policy: str, out_size: tuple[int, int], fill: float = 0.0
) -> Any:
    """Per-pixel maps ``(N, C, size, size)`` of the input taken back to a grid over the photo.

    The part of the input that shows the photo is scaled (bilinear) onto the grid; grid cells the input did
    not show (the edges a centre crop cut) get ``fill``.

    Args:
        maps: tensor of the network's maps (logits or probabilities).
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: one of :data:`RESIZE_POLICIES`.
        out_size: ``(grid width, grid height)`` covering the whole photo.
        fill: value of the cells the input did not show.

    Returns:
        The tensor ``(N, C, grid height, grid width)``.
    """
    new_w, new_h, left, top = fit_layout(width, height, size, policy)
    x0, y0 = max(left, 0), max(top, 0)
    x1, y1 = min(left + new_w, size), min(top + new_h, size)
    grid_w, grid_h = out_size
    # the shown part, in grid cells (photo pixels scaled to the grid)
    gx0, gx1 = round((x0 - left) / new_w * grid_w), round((x1 - left) / new_w * grid_w)
    gy0, gy1 = round((y0 - top) / new_h * grid_h), round((y1 - top) / new_h * grid_h)
    gx1, gy1 = max(gx1, gx0 + 1), max(gy1, gy0 + 1)
    part = torch.nn.functional.interpolate(
        maps[:, :, y0:y1, x0:x1], size=(gy1 - gy0, gx1 - gx0), mode="bilinear", align_corners=False
    )
    if (gx0, gy0, gx1, gy1) == (0, 0, grid_w, grid_h):
        return part
    out = maps.new_full((maps.shape[0], maps.shape[1], grid_h, grid_w), fill)
    out[:, :, gy0:gy1, gx0:gx1] = part[:, :, : grid_h - gy0, : grid_w - gx0]
    return out


class Fit:
    """Transform that turns a PIL photo into the square input (picklable, for data loader processes)."""

    def __init__(self, size: int, policy: str) -> None:
        """Keep the input side and the policy.

        Args:
            size: side of the square input.
            policy: one of :data:`RESIZE_POLICIES`.

        Raises:
            ValueError: an unknown policy.
        """
        if policy not in RESIZE_POLICIES:
            raise ValueError(f"Unknown resize policy '{policy}': use one of {', '.join(RESIZE_POLICIES)}.")
        self.size = size
        self.policy = policy

    def __call__(self, image: Any) -> Any:
        """The square input of a photo.

        Args:
            image: RGB PIL image.

        Returns:
            The ``size`` x ``size`` PIL image.
        """
        return fit_image(image, self.size, self.policy)

    def __repr__(self) -> str:
        """Short description, shown by ``transforms.Compose``.

        Returns:
            For example ``Fit(size=224, policy=letterbox)``.
        """
        return f"Fit(size={self.size}, policy={self.policy})"


def _cosine(start: float, end: float, t: float) -> float:
    """A half cosine from ``start`` (t = 0) to ``end`` (t = 1).

    Args:
        start: value at the beginning.
        end: value at the end.
        t: position, 0..1 (clipped).

    Returns:
        The value at ``t``.
    """
    t = min(1.0, max(0.0, t))
    return end + (start - end) * 0.5 * (1.0 + math.cos(math.pi * t))


def lr_factor(
    name: str, step: int, steps_per_epoch: int, epochs: int, warmup_epochs: float, plateau: float = 1.0
) -> float:
    """Share of the learning rate at a training step (the pure schedule; see :class:`LrSchedule`).

    Args:
        name: one of :data:`SCHEDULERS`.
        step: the step about to run, from 0 over the whole training.
        steps_per_epoch: batches in an epoch.
        epochs: epochs of the training.
        warmup_epochs: epochs of the linear warmup (0 = none; one-cycle has its own ramp and ignores it).
        plateau: the share ``plateau`` has reached (it changes with the selection metric, epoch by epoch).

    Returns:
        The factor that multiplies the learning rate of every parameter group.

    Raises:
        ValueError: an unknown schedule.
    """
    if name not in SCHEDULERS:
        raise ValueError(f"Unknown learning rate schedule '{name}': use one of {', '.join(SCHEDULERS)}.")
    steps_per_epoch = max(1, steps_per_epoch)
    total = max(1, steps_per_epoch * epochs)
    if name == "onecycle":
        peak = max(1, round(ONECYCLE_PEAK * total))
        if step < peak:
            return _cosine(ONECYCLE_LOW, 1.0, step / peak)
        return _cosine(1.0, ONECYCLE_END, (step - peak) / max(1, total - peak))
    warm_steps = round(warmup_epochs * steps_per_epoch)
    warm = WARMUP_START + (1.0 - WARMUP_START) * step / warm_steps if step < warm_steps else 1.0
    if name == "cosine":
        base = _cosine(1.0, 0.0, (step - warm_steps) / max(1, total - warm_steps))
    elif name == "step":
        base = 0.1 ** ((step // steps_per_epoch) // max(1, epochs // 3))
    elif name == "plateau":
        base = plateau
    else:
        base = 1.0
    return warm * base


def improves(score: float, best: float | None, lower: bool = False) -> bool:
    """Whether an epoch's value of the selection metric beats the best so far.

    Args:
        score: the value of this epoch.
        best: the best value so far, or None before the first epoch.
        lower: the metric is an error, where lower is better (the spec's ``lower_is_better``, #619).

    Returns:
        True when there is no best yet, or ``score`` is strictly better than it.
    """
    if best is None:
        return True
    return score < best if lower else score > best


class LrSchedule:
    """Sets the learning rate of an optimizer before every training step (warmup and schedule)."""

    def __init__(
        self,
        optimizer: Any,
        name: str,
        epochs: int,
        steps_per_epoch: int,
        warmup_epochs: float = 0,
        lower: bool = False,
    ) -> None:
        """Remember the starting rates of the optimizer (the 100 % of the schedule).

        Args:
            optimizer: the torch optimizer (its parameter groups keep their own base rates).
            name: one of :data:`SCHEDULERS`.
            epochs: epochs of the training.
            steps_per_epoch: batches in an epoch.
            warmup_epochs: epochs of the linear warmup (0 = none).
            lower: the selection metric is better lower (an error), see :func:`improves`.

        Raises:
            ValueError: an unknown schedule.
        """
        lr_factor(name, 0, steps_per_epoch, epochs, warmup_epochs)  # checks the name
        self.optimizer = optimizer
        self.name, self.epochs, self.steps_per_epoch, self.warmup = (
            name,
            epochs,
            steps_per_epoch,
            warmup_epochs,
        )
        self.base = [float(g["lr"]) for g in optimizer.param_groups]
        self.step_index = 0
        self.plateau = 1.0
        self.best: float | None = None
        self.waited = 0
        self.lower = lower

    def state_dict(self) -> dict[str, Any]:
        """Where the schedule is (to resume a training).

        Returns:
            ``step_index``, ``plateau``, ``best`` and ``waited``.
        """
        return {
            "step_index": self.step_index,
            "plateau": self.plateau,
            "best": self.best,
            "waited": self.waited,
        }

    def load_state_dict(self, state: dict[str, Any]) -> None:
        """Go back to a saved position (the base rates stay those of this optimizer).

        Args:
            state: a dict from :meth:`state_dict`.
        """
        self.step_index = int(state["step_index"])
        self.plateau = float(state["plateau"])
        self.best = None if state["best"] is None else float(state["best"])
        self.waited = int(state["waited"])

    def advance(self) -> None:
        """Set the rate of the step about to run and count it."""
        factor = lr_factor(
            self.name, self.step_index, self.steps_per_epoch, self.epochs, self.warmup, self.plateau
        )
        for group, base in zip(self.optimizer.param_groups, self.base, strict=True):
            group["lr"] = base * factor
        self.step_index += 1

    def end_epoch(self, score: float) -> None:
        """Take the selection metric of an epoch: ``plateau`` lowers the rate when it stalls.

        Args:
            score: the validation value of the selection metric.
        """
        if self.name != "plateau":
            return
        if improves(score, self.best, self.lower):
            self.best, self.waited = score, 0
            return
        self.waited += 1
        if self.waited >= PLATEAU_PATIENCE:
            self.plateau *= PLATEAU_FACTOR
            self.waited = 0

    def lr(self) -> float:
        """The rate of the last parameter group (the head), for the epoch log.

        Returns:
            The current learning rate.
        """
        return float(self.optimizer.param_groups[-1]["lr"])


def amp_enabled(choice: str, device: str) -> tuple[bool, str]:
    """Whether a training uses mixed precision, and a warning when ``on`` cannot be honoured.

    Args:
        choice: the ``amp`` parameter (one of :data:`AMP_CHOICES`).
        device: the torch device of the training (``cpu``, ``mps``, ``cuda`` or ``cuda:N``).

    Returns:
        ``(enabled, warning)``: mixed precision only on CUDA and not ``off``; the warning is empty unless
        ``on`` was asked for on a device without it.

    Raises:
        ValueError: an unknown choice.
    """
    if choice not in AMP_CHOICES:
        raise ValueError(f"Unknown amp choice '{choice}': use one of {', '.join(AMP_CHOICES)}.")
    if choice == "off":
        return False, ""
    if device.startswith("cuda"):
        return True, ""
    if choice == "on":
        return False, f"Mixed precision needs a CUDA GPU: this training runs in full precision on {device}."
    return False, ""


class Precision:
    """Forward passes in float16 (autocast) and a gradient scaler on CUDA, or plain float32 steps."""

    def __init__(self, enabled: bool) -> None:
        """Create the gradient scaler when mixed precision is on.

        Args:
            enabled: use mixed precision (only on a CUDA device: see :func:`amp_enabled`).
        """
        self.enabled = enabled
        self.scaler = torch.amp.GradScaler("cuda") if enabled else None

    def autocast(self, active: bool = True) -> Any:
        """Context of a forward pass: float16 where safe when mixed precision is on.

        Args:
            active: False for evaluation passes, which stay in float32.

        Returns:
            A context manager.
        """
        if self.enabled and active:
            return torch.autocast(device_type="cuda", dtype=torch.float16)
        return contextlib.nullcontext()

    def check(self, loss: Any) -> None:
        """Refuse a loss that is not finite before it reaches the gradients.

        Args:
            loss: the loss tensor of a batch.

        Raises:
            RuntimeError: the loss is NaN or infinite, with a hint about mixed precision when on.
        """
        if bool(torch.isfinite(loss)):
            return
        if self.enabled:
            raise RuntimeError(
                "The loss is not finite (NaN or infinite) with mixed precision: set amp to off or try a "
                "lower learning rate."
            )
        raise RuntimeError("The loss is not finite: try a lower learning rate.")

    def backward(self, loss: Any) -> None:
        """Backward pass of a loss (scaled with mixed precision): the gradients add up to those already there.

        Args:
            loss: the loss tensor.
        """
        if self.scaler is None:
            loss.backward()
        else:
            self.scaler.scale(loss).backward()

    def unscale(self, optimizer: Any) -> None:
        """Bring the gradients back to their real size before they are clipped (mixed precision only).

        Args:
            optimizer: the optimizer whose gradients are scaled.
        """
        if self.scaler is not None:
            self.scaler.unscale_(optimizer)

    def update(self, optimizer: Any) -> None:
        """One optimizer step with the gradients gathered so far (through the scaler with mixed precision).

        Args:
            optimizer: the optimizer.
        """
        if self.scaler is None:
            optimizer.step()
            return
        self.scaler.step(optimizer)
        self.scaler.update()


def updates_per_epoch(batches: int, accumulate: int = 1) -> int:
    """Optimizer updates in an epoch of ``batches`` batches when ``accumulate`` batches make one (#319).

    Args:
        batches: batches in the epoch.
        accumulate: batches whose gradients add up before each update.

    Returns:
        The number of updates (a last, shorter group of batches is an update too).
    """
    return math.ceil(batches / max(1, accumulate))


def ema_decay(updates: int, decay: float = EMA_DECAY) -> float:
    """Decay of the moving average after ``updates`` optimizer steps: low at first, then ``decay``.

    ``(1 + updates) / (10 + updates)`` while it is below ``decay``, so the average follows the first, quickly
    changing weights instead of keeping the random or pretrained ones of the start (short trainings too).

    Args:
        updates: optimizer steps so far (from 1).
        decay: the highest decay.

    Returns:
        The decay of this update.
    """
    return min(decay, (1 + updates) / (10 + updates))


def ema_update(average: dict[str, Array], current: dict[str, Array], decay: float) -> None:
    """Move a moving average of weights towards the current ones, in place (#330).

    Floating-point entries become ``decay * average + (1 - decay) * current``; the others (counters such as
    ``num_batches_tracked``) are copied.

    Args:
        average: the ``state_dict`` of the averaged model (its tensors are changed in place).
        current: the ``state_dict`` of the training model.
        decay: the share of the average that is kept.
    """
    with torch.no_grad():
        for name, value in average.items():
            new = current[name].detach()
            if value.dtype.is_floating_point:
                value.mul_(decay).add_(new.to(value.dtype), alpha=1.0 - decay)
            else:
                value.copy_(new)


class Ema:
    """A moving average of the weights of a model (EMA, #330), updated after every optimizer step.

    The averaged copy (``module``) is what is evaluated and saved as ``best.pt``: it is steadier than the
    weights of the last step, above all in short trainings with little data.
    """

    def __init__(self, model: Any, decay: float = EMA_DECAY) -> None:
        """Copy the model (on its device, in evaluation mode, without gradients).

        Args:
            model: the network that trains.
            decay: the highest decay (:func:`ema_decay`).
        """
        self.source = model
        self.module = copy.deepcopy(model).eval()
        for param in self.module.parameters():
            param.requires_grad_(False)
        self.decay = decay
        self.updates = 0

    def update(self) -> None:
        """Take the weights of the training model into the average (after an optimizer step)."""
        self.updates += 1
        ema_update(self.module.state_dict(), self.source.state_dict(), ema_decay(self.updates, self.decay))

    def state_dict(self) -> dict[str, Any]:
        """What a resumed training needs to go on with the same average.

        Returns:
            ``weights`` (the averaged ``state_dict``) and ``updates``.
        """
        return {"weights": self.module.state_dict(), "updates": self.updates}

    def load_state_dict(self, state: dict[str, Any]) -> None:
        """Go back to a saved average.

        Args:
            state: a dict from :meth:`state_dict`.
        """
        self.module.load_state_dict(state["weights"])
        self.updates = int(state["updates"])


def clip_gradients(optimizer: Any, max_norm: float) -> float:
    """Scale the gradients of an optimizer down so that their global norm is at most ``max_norm`` (#330).

    Args:
        optimizer: the optimizer (every parameter of its groups that has a gradient counts).
        max_norm: the highest norm.

    Returns:
        The norm of the gradients before clipping.
    """
    params = [p for group in optimizer.param_groups for p in group["params"] if p.grad is not None]
    if not params:
        return 0.0
    return float(torch.nn.utils.clip_grad_norm_(params, max_norm))


class Stepper:
    """The training steps of an epoch: a backward pass every batch, an optimizer update every ``accumulate``.

    With gradient accumulation (#319) the gradients of ``accumulate`` batches add up before the optimizer
    moves, so the update is the one of a batch ``accumulate`` times larger (each loss is divided by the
    number of batches of its group). The learning rate schedule counts updates, not batches. Before each
    update the gradients can be clipped (``grad_clip``), and after it the moving average of the weights
    (``ema``) takes the new weights (#330).
    """

    def __init__(
        self,
        optimizer: Any,
        precision: Precision,
        schedule: LrSchedule | None = None,
        accumulate: int = 1,
        grad_clip: float = 0.0,
        ema: Ema | None = None,
    ) -> None:
        """Keep what a step needs.

        Args:
            optimizer: the optimizer.
            precision: the mixed precision of the training.
            schedule: the learning rate schedule, advanced before each update (``None``: a fixed rate).
            accumulate: batches whose gradients add up before each update (1 = every batch).
            grad_clip: the highest norm of the gradients (0 = no clipping).
            ema: the moving average of the weights, updated after each update (``None``: none).

        Raises:
            ValueError: ``accumulate`` below 1 or a negative ``grad_clip``.
        """
        if accumulate < 1:
            raise ValueError(f"accumulate must be at least 1, not {accumulate}.")
        if grad_clip < 0:
            raise ValueError(f"grad_clip cannot be negative ({grad_clip}).")
        self.optimizer, self.precision, self.schedule = optimizer, precision, schedule
        self.accumulate, self.grad_clip, self.ema = accumulate, grad_clip, ema
        self.updates = 0

    def __call__(self, loss: Any, step: int, steps: int) -> bool:
        """Take the loss of batch ``step`` of ``steps``: backward, and an update at the end of its group.

        Args:
            loss: the loss tensor of the batch.
            step: the batch, from 1.
            steps: batches in the epoch.

        Returns:
            Whether the optimizer moved (the last batch of a group, or of the epoch).

        Raises:
            RuntimeError: the loss is not finite.
        """
        self.precision.check(loss)
        first = (step - 1) // self.accumulate * self.accumulate  # batches before this group
        group = min(self.accumulate, steps - first)
        if step == first + 1:
            self.optimizer.zero_grad()
        self.precision.backward(loss / group if group > 1 else loss)
        if step < first + group:
            return False
        if self.schedule is not None:
            self.schedule.advance()
        if self.grad_clip > 0:
            self.precision.unscale(self.optimizer)
            clip_gradients(self.optimizer, self.grad_clip)
        self.precision.update(self.optimizer)
        if self.ema is not None:
            self.ema.update()
        self.updates += 1
        return True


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


def is_out_of_memory(exc: BaseException) -> bool:
    """Whether an error is the GPU running out of memory.

    Args:
        exc: the error raised by a training step.

    Returns:
        True for ``torch.cuda.OutOfMemoryError`` or a runtime error that says "out of memory".
    """
    kind = getattr(torch.cuda, "OutOfMemoryError", None)
    if kind is not None and isinstance(exc, kind):
        return True
    return isinstance(exc, RuntimeError) and "out of memory" in str(exc).lower()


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
    saved = {k: v.detach().clone() for k, v in model.state_dict().items()}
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
    """
    while True:
        try:
            try_batch(batch)
            return batch
        except Exception as exc:  # noqa: BLE001 - only running out of memory is handled here
            if not is_out_of_memory(exc):
                raise
            if clear is not None:
                clear()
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
    """
    if not path.exists():
        raise CodedFailure("This run has no checkpoint to resume from.", "resume_no_checkpoint")
    # weights_only=False: last.pt is written by this worker (never a downloaded file)
    checkpoint = torch.load(path, map_location="cpu", weights_only=False)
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


# -- class imbalance (#147) ---------------------------------------------------


def sample_weights(
    groups: list[list[int]], mode: str = "uniform", threshold: float = REPEAT_THRESHOLD
) -> list[float] | None:
    """How often each training image is drawn, from the classes it shows (#328).

    - ``uniform``: no weights, every image once per epoch (shuffled).
    - ``balanced``: an image weighs the inverse of the number of images of its rarest class, so every class is
      drawn about as often; images without any class count as one more class (the background).
    - ``repeat_factor`` (LVIS): a class in a share ``f`` of the images below ``threshold`` gets the factor
      ``sqrt(threshold / f)``, and an image the factor of its rarest class (1 for the others).

    Args:
        groups: the classes (indexes) each training image shows, in image order.
        mode: one of :data:`SAMPLING_CHOICES`.
        threshold: the share of images under which ``repeat_factor`` repeats a class.

    Returns:
        One weight per image (only their ratios matter), or ``None`` for ``uniform``.

    Raises:
        ValueError: an unknown mode.
    """
    if mode not in SAMPLING_CHOICES:
        raise ValueError(f"Unknown sampling '{mode}': use one of {', '.join(SAMPLING_CHOICES)}.")
    if mode == "uniform" or not groups:
        return None
    images: dict[int, int] = {}
    for classes in groups:
        for c in set(classes):
            images[c] = images.get(c, 0) + 1
    if mode == "balanced":
        empty = sum(1 for classes in groups if not classes)
        return [max(1.0 / images[c] for c in classes) if classes else 1.0 / empty for classes in groups]
    total = len(groups)
    factor = {c: max(1.0, math.sqrt(threshold / (n / total))) for c, n in images.items()}
    return [max((factor[c] for c in classes), default=1.0) for classes in groups]


def drop_last_batch(count: int, batch_size: int, train: bool) -> bool:
    """Whether the training loader drops its last batch: it would hold a single image (#998).

    Batch norm cannot train on one image. The last batch is dropped only when another, full, batch remains;
    a batch of one image that still happens (a training part of one image, a batch size of 1) fails with
    ``single_image_batch`` (:func:`coded`).

    Args:
        count: images (or draws of the weighted sampler) per epoch.
        batch_size: images per batch.
        train: the loader of the training part (the others keep every image).

    Returns:
        The ``drop_last`` of the ``DataLoader``.
    """
    return train and batch_size > 1 and count > batch_size and count % batch_size == 1


def weighted_sampler(weights: list[float], generator: Any) -> Any:
    """A sampler that draws as many images as the part has, with replacement, by their weights (#328).

    The epoch keeps its number of batches (the learning rate schedule is unchanged); a heavy image may come
    twice in an epoch and a light one not at all.

    Args:
        weights: one weight per image (:func:`sample_weights`).
        generator: the seeded torch generator of the training (a resume restores it).

    Returns:
        A ``WeightedRandomSampler``.
    """
    return WeightedRandomSampler(weights, num_samples=len(weights), replacement=True, generator=generator)


def describe_sampling(mode: str, weights: list[float] | None) -> str:
    """One line of the training log about how the images are drawn.

    Args:
        mode: one of :data:`SAMPLING_CHOICES`.
        weights: the weights of :func:`sample_weights` (``None`` for ``uniform``).

    Returns:
        The line.
    """
    if not weights:
        return "Sampling: uniform (every training image once per epoch)."
    ratio = max(weights) / min(weights)
    return f"Sampling: {mode} (the most drawn image comes up {ratio:.3g} times as often as the least drawn)."


def class_weights(counts: list[int], mode: str = "none", cap: float = WEIGHT_CAP) -> list[float] | None:
    """Weight of each class from how often it appears in the training part.

    ``inverse`` gives each class the inverse of its count, so rare classes count more in the loss. The
    heaviest weight is at most ``cap`` times the lightest one (a very rare class must not dominate), a class
    with no example takes the heaviest weight, and the weights are scaled to a mean of 1.

    Args:
        counts: examples (images or pixels) of each class in the training part, in class order.
        mode: ``none`` (no weights) or ``inverse``.
        cap: the largest ratio between two weights.

    Returns:
        One weight per class, or ``None`` for ``none`` and when no class has an example.

    Raises:
        ValueError: An unknown mode.
    """
    if mode not in CLASS_WEIGHT_CHOICES:
        raise ValueError(f"Unknown class weights '{mode}'.")
    present = [c for c in counts if c > 0]
    if mode == "none" or not present:
        return None
    top = max(present)  # the most frequent class is the lightest: weight 1 before the scale
    ratios = [min(cap, top / c) if c > 0 else cap for c in counts]
    mean = sum(ratios) / len(ratios)
    return [r / mean for r in ratios]


class FocalLoss(torch.nn.Module):
    """Focal loss: cross-entropy that counts easy examples less, ``(1 - p) ** gamma`` times the loss."""

    def __init__(self, gamma: float = 2.0, weight: Array = None, label_smoothing: float = 0.0) -> None:
        """Keep the settings.

        Args:
            gamma: focusing strength (0 is plain cross-entropy).
            weight: optional per-class weights (a tensor), as in ``CrossEntropyLoss``.
            label_smoothing: label smoothing of the underlying cross-entropy.
        """
        super().__init__()
        self.gamma = gamma
        self.label_smoothing = label_smoothing
        self.register_buffer("weight", weight)

    def forward(self, logits: Array, target: Array) -> Array:
        """The loss of a batch.

        Args:
            logits: ``(N, C)`` or ``(N, C, ...)`` scores.
            target: ``(N, ...)`` class indices.

        Returns:
            The scalar loss (the mean, divided by the sum of the weights of the targets when weighted).
        """
        plain = torch.nn.functional.cross_entropy(
            logits, target, reduction="none", label_smoothing=self.label_smoothing
        )
        weighted = torch.nn.functional.cross_entropy(
            logits, target, weight=self.weight, reduction="none", label_smoothing=self.label_smoothing
        )
        loss = (1.0 - torch.exp(-plain)).clamp(min=0.0) ** self.gamma * weighted
        if self.weight is None:
            return loss.mean()
        return loss.sum() / self.weight[target].sum().clamp(min=1e-8)


class DiceLoss(torch.nn.Module):
    """Soft multi-class Dice loss: one minus the mean Dice of the classes over the batch."""

    def __init__(self, weight: Array = None) -> None:
        """Keep the class weights.

        Args:
            weight: optional per-class weights (a tensor) for the mean over the classes.
        """
        super().__init__()
        self.register_buffer("weight", weight)

    def forward(self, logits: Array, target: Array) -> Array:
        """The loss of a batch.

        Args:
            logits: ``(N, C, H, W)`` scores.
            target: ``(N, H, W)`` class indices.

        Returns:
            The scalar loss.
        """
        n = logits.shape[1]
        probs = logits.float().softmax(dim=1)
        onehot = torch.nn.functional.one_hot(target, n).permute(0, 3, 1, 2).to(probs.dtype)
        inter = (probs * onehot).sum(dim=(0, 2, 3))
        total = probs.sum(dim=(0, 2, 3)) + onehot.sum(dim=(0, 2, 3))
        dice = (2.0 * inter + DICE_SMOOTH) / (total + DICE_SMOOTH)
        if self.weight is None:
            return 1.0 - dice.mean()
        return 1.0 - (dice * self.weight).sum() / self.weight.sum()


class CrossEntropyDiceLoss(torch.nn.Module):
    """Cross-entropy plus soft Dice loss."""

    def __init__(self, weight: Array = None) -> None:
        """Build the two terms.

        Args:
            weight: optional per-class weights (a tensor) for both terms.
        """
        super().__init__()
        self.ce = torch.nn.CrossEntropyLoss(weight=weight)
        self.dice = DiceLoss(weight)

    def forward(self, logits: Array, target: Array) -> Array:
        """The loss of a batch.

        Args:
            logits: ``(N, C, H, W)`` scores.
            target: ``(N, H, W)`` class indices.

        Returns:
            The scalar loss.
        """
        return self.ce(logits, target) + self.dice(logits, target)


def build_loss(
    name: str,
    weights: list[float] | None = None,
    label_smoothing: float = 0.0,
    gamma: float = 2.0,
) -> Any:
    """The loss function of a training.

    Args:
        name: ``cross_entropy``, ``focal``, ``dice`` or ``cross_entropy_dice``.
        weights: per-class weights from :func:`class_weights` (``None`` for none).
        label_smoothing: label smoothing (cross-entropy and focal).
        gamma: focal loss focusing strength.

    Returns:
        A ``torch.nn.Module`` ``(logits, target)``; move it to the device (its weights are buffers).

    Raises:
        ValueError: An unknown loss.
    """
    weight = None if weights is None else torch.tensor(weights, dtype=torch.float32)
    if name == "cross_entropy":
        return torch.nn.CrossEntropyLoss(weight=weight, label_smoothing=label_smoothing)
    if name == "focal":
        return FocalLoss(gamma, weight, label_smoothing)
    if name == "dice":
        return DiceLoss(weight)
    if name == "cross_entropy_dice":
        return CrossEntropyDiceLoss(weight)
    raise ValueError(f"Unknown loss '{name}'.")
