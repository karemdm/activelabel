"""Learning-rate schedules, mixed precision, the moving average of the weights and the optimizer step."""

from __future__ import annotations

import contextlib
import copy
import math
from collections.abc import Mapping
from typing import Any

import torch

try:
    from activelabel.training.workers import run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    import run_failures  # type: ignore[no-redef]
try:
    from activelabel.training.workers.fitting import Array
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from fitting import Array  # type: ignore[no-redef]

SCHEDULERS = ("none", "cosine", "step", "onecycle", "plateau")
WARMUP_START = 0.001  # share of the learning rate at the first warmup step
ONECYCLE_PEAK = 0.3  # share of the steps that one-cycle spends going up
ONECYCLE_LOW = 1 / 25  # one-cycle starts at this share of the learning rate...
ONECYCLE_END = 1 / 25e4  # ...and ends at this one (the PyTorch defaults)
PLATEAU_PATIENCE = 2  # epochs without improvement before plateau lowers the rate
PLATEAU_FACTOR = 0.1
AMP_CHOICES = ("auto", "on", "off")
#: Highest decay of the moving average of the weights (#330); the first updates use a lower one.
EMA_DECAY = 0.999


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
        raise run_failures.CodedValueError(
            f"Unknown learning rate schedule '{name}': use one of {', '.join(SCHEDULERS)}.",
            "schedule_unknown",
            name=name,
            options=", ".join(SCHEDULERS),
        )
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


def _valid(value: float | None) -> bool:
    """Whether a value of the selection metric is a number (not None, NaN or infinite).

    Args:
        value: the value of an epoch, or None when the metric is not defined (the R² of a target that does
            not vary).

    Returns:
        True for a finite number.
    """
    return value is not None and math.isfinite(value)


def improves(score: float | None, best: float | None, lower: bool = False) -> bool:
    """Whether an epoch's value of the selection metric beats the best so far.

    A value that is not a number (None for an undefined R², NaN) never beats a real one. The first epoch is
    kept whatever it is, and a real value replaces a best that is not a number, so a NaN in the first epoch
    does not block the choice of the best epoch (#4526).

    Args:
        score: the value of this epoch (None or NaN when the metric is not defined).
        best: the best value so far, or None before the first epoch.
        lower: the metric is an error, where lower is better (the spec's ``lower_is_better``, #619).

    Returns:
        True when there is no best yet, or ``score`` is a number and the best is not, or ``score`` is
        strictly better than it.
    """
    if best is None:
        return True
    if score is None or not _valid(score):
        return False
    if not _valid(best) or best is None:
        return True
    return score < best if lower else score > best


def improves_by_tie(
    score: float | None, best: float | None, lower: bool, tie: float | None, best_tie: float | None
) -> bool:
    """Whether an epoch beats the best so far, a tie of the selection metric broken by a second one (#2233).

    A keypoint model whose OKS mAP stays at 0 for every epoch would otherwise keep epoch 1 although its
    PCK (the share of points found) keeps rising; the other tasks break the tie by the mean best IoU of their
    boxes or masks, or the certainty of their regions (#4239). The second metric only decides between equal
    values of the first and has the same direction (higher is better).

    Args:
        score: the selection metric of this epoch.
        best: the selection metric of the best epoch so far, or None before the first epoch.
        lower: the selection metric is an error, where lower is better.
        tie: the tie-breaking metric of this epoch, or None when the task has none.
        best_tie: the tie-breaking metric of the best epoch so far, or None.

    Returns:
        True when there is no best yet, ``score`` is strictly better, or it is equal and ``tie`` is higher.
    """
    if improves(score, best, lower):
        return True
    return _valid(best) and score == best and tie is not None and best_tie is not None and tie > best_tie


def keeps(
    score: float | None,
    best: float | None,
    lower: bool,
    params: Mapping[str, Any],
    ties: tuple[float | None, float | None] = (None, None),
) -> bool:
    """Whether a training keeps this epoch as its result: the best so far, or every one with ``last`` (#980).

    Args:
        score: the value of this epoch.
        best: the best value so far, or None before the first epoch.
        lower: the metric is an error, where lower is better.
        params: the run's parameters; their ``fold_epoch`` is ``best`` (chosen by the validation, also for a
            run made before the option) or ``last`` (no choice: the last epoch is the result, and early
            stopping never comes).
        ties: the tie-breaking metric of this epoch and of the best one (see :func:`improves_by_tie`).

    Returns:
        True when the epoch becomes the kept one.
    """
    return params.get("fold_epoch") == "last" or improves_by_tie(score, best, lower, *ties)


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

    def end_epoch(self, score: float | None) -> None:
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
    """Whether a training uses mixed precision, and a warning when ``on`` cannot be honored.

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
        raise run_failures.CodedValueError(
            f"Unknown amp choice '{choice}': use one of {', '.join(AMP_CHOICES)}.",
            "amp_unknown",
            name=choice,
            options=", ".join(AMP_CHOICES),
        )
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
            raise run_failures.CodedRuntimeError(
                "The loss is not finite (NaN or infinite) with mixed precision: set amp to off or try a "
                "lower learning rate.",
                "loss_not_finite_amp",
            )
        raise run_failures.CodedRuntimeError(
            "The loss is not finite: try a lower learning rate.", "loss_not_finite"
        )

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
            raise run_failures.CodedValueError(
                f"accumulate must be at least 1, not {accumulate}.", "accumulate_invalid", value=accumulate
            )
        if grad_clip < 0:
            raise run_failures.CodedValueError(
                f"grad_clip cannot be negative ({grad_clip}).", "grad_clip_invalid", value=grad_clip
            )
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
