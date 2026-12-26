"""The loss functions of the workers: focal, Dice and their combination.

Every loss takes an ``ignore_index``, as ``torch.nn.CrossEntropyLoss`` does: the targets of that value (the
pixels outside the photo in semantic segmentation, #2847) count in no term of the loss.
"""

from __future__ import annotations

from typing import Any

import torch

try:
    from activelabel.training.workers.fitting import Array
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from fitting import Array  # type: ignore[no-redef]

DICE_SMOOTH = 1.0
NO_IGNORE = -100  # PyTorch's default ignore_index: no class has it


class FocalLoss(torch.nn.Module):
    """Focal loss: cross-entropy that counts easy examples less, ``(1 - p) ** gamma`` times the loss."""

    def __init__(
        self,
        gamma: float = 2.0,
        weight: Array = None,
        label_smoothing: float = 0.0,
        ignore_index: int = NO_IGNORE,
    ) -> None:
        """Keep the settings.

        Args:
            gamma: focusing strength (0 is plain cross-entropy).
            weight: optional per-class weights (a tensor), as in ``CrossEntropyLoss``.
            label_smoothing: label smoothing of the underlying cross-entropy.
            ignore_index: target value left out of the loss.
        """
        super().__init__()
        self.gamma = gamma
        self.label_smoothing = label_smoothing
        self.ignore_index = ignore_index
        self.register_buffer("weight", weight)

    def forward(self, logits: Array, target: Array) -> Array:
        """The loss of a batch.

        Args:
            logits: ``(N, C)`` or ``(N, C, ...)`` scores.
            target: ``(N, ...)`` class indices.

        Returns:
            The scalar loss (the mean over the targets not ignored, divided by the sum of their weights when
            weighted).
        """
        common = {
            "reduction": "none",
            "label_smoothing": self.label_smoothing,
            "ignore_index": self.ignore_index,
        }
        plain = torch.nn.functional.cross_entropy(logits, target, **common)
        weighted = torch.nn.functional.cross_entropy(logits, target, weight=self.weight, **common)
        loss = (1.0 - torch.exp(-plain)).clamp(min=0.0) ** self.gamma * weighted
        kept = target != self.ignore_index
        if self.weight is None:
            return loss.sum() / kept.sum().clamp(min=1)
        return loss.sum() / (self.weight[target.where(kept, 0)] * kept).sum().clamp(min=1e-8)


class DiceLoss(torch.nn.Module):
    """Soft multi-class Dice loss: one minus the mean Dice of the classes over the batch."""

    def __init__(self, weight: Array = None, ignore_index: int = NO_IGNORE) -> None:
        """Keep the class weights.

        Args:
            weight: optional per-class weights (a tensor) for the mean over the classes.
            ignore_index: target value whose pixels count in no class.
        """
        super().__init__()
        self.register_buffer("weight", weight)
        self.ignore_index = ignore_index

    def forward(self, logits: Array, target: Array) -> Array:
        """The loss of a batch.

        Args:
            logits: ``(N, C, H, W)`` scores.
            target: ``(N, H, W)`` class indices.

        Returns:
            The scalar loss.
        """
        n = logits.shape[1]
        kept = (target != self.ignore_index).unsqueeze(1)
        probs = logits.float().softmax(dim=1) * kept
        safe = target.where(target != self.ignore_index, 0)
        onehot = torch.nn.functional.one_hot(safe, n).permute(0, 3, 1, 2).to(probs.dtype) * kept
        inter = (probs * onehot).sum(dim=(0, 2, 3))
        total = probs.sum(dim=(0, 2, 3)) + onehot.sum(dim=(0, 2, 3))
        dice = (2.0 * inter + DICE_SMOOTH) / (total + DICE_SMOOTH)
        if self.weight is None:
            return 1.0 - dice.mean()
        return 1.0 - (dice * self.weight).sum() / self.weight.sum()


class CrossEntropyDiceLoss(torch.nn.Module):
    """Cross-entropy plus soft Dice loss."""

    def __init__(self, weight: Array = None, ignore_index: int = NO_IGNORE) -> None:
        """Build the two terms.

        Args:
            weight: optional per-class weights (a tensor) for both terms.
            ignore_index: target value left out of both terms.
        """
        super().__init__()
        self.ce = torch.nn.CrossEntropyLoss(weight=weight, ignore_index=ignore_index)
        self.dice = DiceLoss(weight, ignore_index)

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
    ignore_index: int = NO_IGNORE,
) -> Any:
    """The loss function of a training.

    Args:
        name: ``cross_entropy``, ``focal``, ``dice`` or ``cross_entropy_dice``.
        weights: per-class weights from :func:`class_weights` (``None`` for none).
        label_smoothing: label smoothing (cross-entropy and focal).
        gamma: focal loss focusing strength.
        ignore_index: target value left out of the loss (semantic segmentation: the pixels outside the
            photo); the default ignores nothing.

    Returns:
        A ``torch.nn.Module`` ``(logits, target)``; move it to the device (its weights are buffers).

    Raises:
        ValueError: An unknown loss.
    """
    weight = None if weights is None else torch.tensor(weights, dtype=torch.float32)
    if name == "cross_entropy":
        return torch.nn.CrossEntropyLoss(
            weight=weight, label_smoothing=label_smoothing, ignore_index=ignore_index
        )
    if name == "focal":
        return FocalLoss(gamma, weight, label_smoothing, ignore_index)
    if name == "dice":
        return DiceLoss(weight, ignore_index)
    if name == "cross_entropy_dice":
        return CrossEntropyDiceLoss(weight, ignore_index)
    raise ValueError(f"Unknown loss '{name}'.")
