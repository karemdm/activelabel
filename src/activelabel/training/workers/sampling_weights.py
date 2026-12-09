"""How images and classes are drawn and weighted: sampling, class weights and the last batch."""

from __future__ import annotations

import math
from typing import Any

from torch.utils.data import WeightedRandomSampler

CLASS_WEIGHT_CHOICES = ("none", "inverse")
WEIGHT_CAP = 10.0  # the heaviest class weighs at most this many times the lightest one
#: How the training images are drawn (#328): each once per epoch, by class, or by repeat factor.
SAMPLING_CHOICES = ("uniform", "balanced", "repeat_factor")
#: Repeat factor sampling: a class in fewer than this share of the training images is repeated (LVIS).
REPEAT_THRESHOLD = 0.1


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
