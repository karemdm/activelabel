"""The loss functions of the workers: focal, Dice and their combination."""

from __future__ import annotations

from typing import Any

import torch

try:
    from activelabel.training.workers.fitting import Array
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from fitting import Array  # type: ignore[no-redef]

DICE_SMOOTH = 1.0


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
