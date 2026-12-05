"""How unsure a model was about an image: a number from 0 (sure) to 1 (as unsure as it gets).

The prediction worker (``training/workers/predict.py``) sends, with each image of a pre-annotation run, a
small summary of its confidence (the *signals*, kept by :mod:`activelabel.active_learning.signals`):

- a classification model: ``p1`` and ``p2``, the two highest class probabilities, and ``entropy``, the entropy
  of the whole distribution divided by its largest possible value (so 0..1);
- a detection, keypoints or instance segmentation model: ``scores``, the confidence of every candidate object
  kept down to half the run's minimum confidence (after the class choice, overlap removal and the most
  detections);
- a semantic segmentation model: ``confidence``, the mean over the pixels of the highest class probability;
- a regression model: nothing (it gives no confidence): only diversity can choose its images.

The strategies of each kind (:data:`STRATEGIES`) turn a summary into one number with :func:`score`. The
default of detection, keypoints and instance segmentation is ``object_entropy`` (``mean_confidence``, the
former default, is still offered): it also sees the candidates below the run's minimum confidence.
"""

from __future__ import annotations

import math
from typing import Any

#: Strategies of each kind of model, the default first.
STRATEGIES: dict[str, tuple[str, ...]] = {
    "classification": ("entropy", "margin", "least_confidence"),
    "detection": ("object_entropy", "mean_confidence", "min_confidence", "count_disagreement"),
    "keypoints": ("object_entropy", "mean_confidence", "min_confidence", "count_disagreement"),
    "instance": ("object_entropy", "mean_confidence", "min_confidence", "count_disagreement"),
    "semantic": ("pixel_confidence",),
    "regression": (),
}
DIGITS = 4


def strategies(kind: str) -> tuple[str, ...]:
    """The uncertainty strategies that fit a kind of model.

    Args:
        kind: Kind of the model (``classification``, ``detection``...).

    Returns:
        The strategies, the default first; empty for a kind without a confidence (regression) or unknown.
    """
    return STRATEGIES.get(kind, ())


def least_confidence(p1: float) -> float:
    """``1 - p1``: high when even the chosen class is not likely.

    Args:
        p1: Highest class probability.

    Returns:
        The uncertainty (0..1).
    """
    return _clip(1.0 - p1)


def margin(p1: float, p2: float) -> float:
    """``1 - (p1 - p2)``: high when the two most likely classes are close.

    Args:
        p1: Highest class probability.
        p2: Second highest class probability.

    Returns:
        The uncertainty (0..1).
    """
    return _clip(1.0 - (p1 - p2))


def kept(scores: list[float], threshold: float) -> list[float]:
    """The confidences of the objects a run keeps (at least its minimum confidence).

    Args:
        scores: Confidence of every candidate object.
        threshold: Minimum confidence of the run.

    Returns:
        The confidences at or above ``threshold``.
    """
    return [s for s in scores if s >= threshold]


def box_confidence(scores: list[float], threshold: float, worst: bool) -> float:
    """``1 -`` the mean (or the lowest) confidence of the objects the run keeps.

    An image where the run keeps no object but saw weaker candidates is as unsure as its best candidate is
    weak (``1 -`` its confidence); an image without any candidate scores 0: there is nothing to doubt.

    Args:
        scores: Confidence of every candidate object.
        threshold: Minimum confidence of the run.
        worst: True for the lowest confidence, False for the mean.

    Returns:
        The uncertainty (0..1).
    """
    found = kept(scores, threshold)
    if not found:
        return _clip(1.0 - max(scores)) if scores else 0.0
    return _clip(1.0 - (min(found) if worst else sum(found) / len(found)))


def binary_entropy(p: float) -> float:
    """Entropy of "the object is there" with probability ``p``, in bits: 1 at 0.5, 0 at 0 and 1.

    Args:
        p: Confidence of the object.

    Returns:
        The entropy (0..1).
    """
    p = _clip(p)
    if p in (0.0, 1.0):
        return 0.0
    return _clip(-(p * math.log2(p) + (1.0 - p) * math.log2(1.0 - p)))


def object_entropy(scores: list[float]) -> float:
    """The highest :func:`binary_entropy` over every candidate object of the image.

    Every candidate the summary kept counts, also those below the run's minimum confidence: an image with
    one sure object and several candidates near 0.5 is unsure, and the value is not capped by the threshold.
    An image without any candidate scores 0 (the suggestion can reserve a share of the batch for those).

    Args:
        scores: Confidence of every candidate object.

    Returns:
        The uncertainty (0..1).
    """
    return max((binary_entropy(s) for s in scores), default=0.0)


def count_disagreement(scores: list[float], threshold: float) -> float:
    """Share of the objects whose existence depends on the threshold.

    Objects are counted with a loose threshold (half the run's) and a strict one (halfway between the run's
    and 1): ``(loose - strict) / loose``. 0 when every object is clearly there (or there is none), 1 when none
    is.

    Args:
        scores: Confidence of every candidate object.
        threshold: Minimum confidence of the run.

    Returns:
        The uncertainty (0..1).
    """
    loose = sum(1 for s in scores if s >= threshold / 2)
    strict = sum(1 for s in scores if s >= threshold + (1.0 - threshold) / 2)
    return _clip((loose - strict) / loose) if loose else 0.0


def score(kind: str, strategy: str, signals: dict[str, Any], threshold: float = 0.5) -> float | None:
    """The uncertainty of one image with one strategy.

    Args:
        kind: Kind of the model that made the signals.
        strategy: One of :func:`strategies` of that kind.
        signals: The confidence summary of the image (see the module docstring).
        threshold: Minimum confidence of the run (detection strategies).

    Returns:
        The uncertainty (0..1, rounded to 4 digits), or None when the summary lacks what the strategy needs.

    Raises:
        ValueError: The strategy does not fit this kind of model.
    """
    if strategy not in strategies(kind):
        raise ValueError(f"The strategy {strategy} does not fit {kind} models.")
    try:
        if strategy == "least_confidence":
            value = least_confidence(float(signals["p1"]))
        elif strategy == "margin":
            value = margin(float(signals["p1"]), float(signals["p2"]))
        elif strategy == "entropy":
            value = _clip(float(signals["entropy"]))
        elif strategy == "pixel_confidence":
            value = least_confidence(float(signals["confidence"]))
        else:
            scores = [float(s) for s in signals["scores"]]
            if strategy == "count_disagreement":
                value = count_disagreement(scores, threshold)
            elif strategy == "object_entropy":
                value = object_entropy(scores)
            else:
                value = box_confidence(scores, threshold, worst=strategy == "min_confidence")
    except (KeyError, TypeError, ValueError):
        return None
    return round(value, DIGITS)


def _clip(value: float) -> float:
    """Keep a value in 0..1 (rounding of the probabilities can push it a little out).

    Args:
        value: The value.

    Returns:
        The value, clipped to 0..1.
    """
    return min(1.0, max(0.0, value))
