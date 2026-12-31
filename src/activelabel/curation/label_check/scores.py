"""The numbers of the label check for a classification (#881, #900): possible label errors and hard images.

Everything is numpy, with no FiftyOne and no cleanlab. Two ways to look at a label:

- **Mistakenness**: how likely the image's class is wrong, from what the model predicts. It follows FiftyOne
  Brain's rule, so the numbers of the checks made with the Brain stay comparable: with the model's raw
  outputs (``logits``) the weight of the doubt is ``exp(-entropy)`` of the probabilities, without them it is
  the confidence of the predicted class. The value is 0..1; 0.5 is "no opinion", above it the label is
  probably wrong, below it probably right.
- **Confident learning** (:func:`label_issues`): a class's own threshold is the mean probability the model
  gives to that class on the images labeled with it; an image is *confidently* of the class whose
  probability reaches its threshold. A label is a likely error when the image is confidently of another
  class and not of its own. This needs the probabilities of every class, so it is only done with logits.

Hardness is the entropy of the probabilities: how undecided the model is on the image, whatever the label.
"""

from __future__ import annotations

import numpy as np

Array = np.ndarray

#: Mistakenness of an image the model gave no class to (it is not sure of anything).
NO_PREDICTION = 1.0
#: Threshold of a class no image is labeled with: no probability reaches it, so it never counts as confident.
UNSEEN_THRESHOLD = np.inf


def softmax(logits: Array) -> Array:
    """The probabilities of the raw outputs, row by row.

    Args:
        logits: Raw outputs, ``(images, classes)`` or ``(classes,)``.

    Returns:
        Probabilities of the same shape, each row adding up to 1.
    """
    values = np.asarray(logits, dtype=np.float64)
    exp = np.exp(values - values.max(axis=-1, keepdims=True))
    return exp / exp.sum(axis=-1, keepdims=True)


def entropy(probs: Array) -> Array:
    """The Shannon entropy (natural log) of each row of probabilities.

    Args:
        probs: Probabilities, ``(images, classes)`` or ``(classes,)``.

    Returns:
        The entropy of each row (0 when the model is certain, ``log(classes)`` when it is undecided).
    """
    values = np.asarray(probs, dtype=np.float64)
    return -np.sum(np.where(values > 0, values * np.log(np.where(values > 0, values, 1.0)), 0.0), axis=-1)


def hardness(logits: Array) -> Array:
    """How hard each image is for the model: the entropy of its probabilities.

    Args:
        logits: Raw outputs, ``(images, classes)``.

    Returns:
        One value per image, higher for the images the model is less sure about.
    """
    return entropy(softmax(logits))


def class_mistakenness(agrees: Array | bool, certainty: Array | float) -> Array:
    """Mistakenness of a class from the prediction's certainty (FiftyOne Brain's rule).

    Args:
        agrees: Whether the predicted class is the labeled one, per image.
        certainty: How much the prediction is to be trusted, 0..1 (the confidence, or ``exp(-entropy)``).

    Returns:
        ``(1 + certainty)/2`` when the prediction differs from the label and ``(1 - certainty)/2`` when it
        agrees: near 1 for a sure disagreement, near 0 for a sure agreement, 0.5 for an unsure prediction.
    """
    sign = np.where(np.asarray(agrees, dtype=bool), -1.0, 1.0)
    return (sign * np.asarray(certainty, dtype=np.float64) + 1.0) / 2.0


def mistakenness_from_logits(logits: Array, given: Array) -> Array:
    """Mistakenness of each image's class from the model's raw outputs.

    Args:
        logits: Raw outputs, ``(images, classes)``.
        given: Labeled class of each image, as an index of the model's classes (-1 when the model does not
            have it, which is always a disagreement).

    Returns:
        One value per image, 0..1.
    """
    values = np.asarray(logits, dtype=np.float64).reshape(len(given), -1)
    agrees = values.argmax(axis=1) == np.asarray(given)
    return class_mistakenness(agrees, np.exp(-entropy(softmax(values))))


def mistakenness_from_labels(predicted: list[int | None], confidence: list[float], given: Array) -> Array:
    """Mistakenness of each image's class from the model's best class and its confidence.

    Args:
        predicted: Best class of each image as an index (None: the model gave none).
        confidence: Confidence of that class, 0..1.
        given: Labeled class of each image, same index (-1 when the model does not have it).

    Returns:
        One value per image, 0..1 (:data:`NO_PREDICTION` where the model gave no class).
    """
    best = np.array([-2 if p is None else p for p in predicted])
    values = class_mistakenness(best == np.asarray(given), np.asarray(confidence, dtype=np.float64))
    return np.where(best == -2, NO_PREDICTION, values)


def class_thresholds(probs: Array, given: Array) -> Array:
    """The confident-learning threshold of each class: the mean probability on the images labeled with it.

    Args:
        probs: Probabilities, ``(images, classes)``.
        given: Labeled class of each image, as a column of ``probs`` (-1: not a class of the model).

    Returns:
        One threshold per class (:data:`UNSEEN_THRESHOLD` for a class no image is labeled with).
    """
    classes = probs.shape[1]
    out = np.full(classes, UNSEEN_THRESHOLD)
    for c in range(classes):
        rows = np.asarray(given) == c
        if rows.any():
            out[c] = probs[rows, c].mean()
    return out


def confident_classes(probs: Array, thresholds: Array) -> Array:
    """The class each image is confidently of: the likeliest of the classes whose threshold it reaches.

    Args:
        probs: Probabilities, ``(images, classes)``.
        thresholds: Threshold of each class (:func:`class_thresholds`).

    Returns:
        One class index per image, -1 for an image that reaches no class's threshold.
    """
    reached = probs >= thresholds[None, :]
    best = np.where(reached, probs, -1.0).argmax(axis=1)
    return np.where(reached.any(axis=1), best, -1)


def label_issues(probs: Array, given: Array) -> tuple[Array, Array]:
    """The images whose label is a likely error by confident learning, and the class they are likely of.

    An image is flagged when it is confidently of a class other than the labeled one. An image whose label
    is not a class of the model is never flagged (the model has nothing to say about it), nor is one that
    reaches no threshold.

    Args:
        probs: Probabilities, ``(images, classes)``; the better the more they are out-of-sample.
        given: Labeled class of each image, as a column of ``probs`` (-1: not a class of the model).

    Returns:
        ``(flagged, suggested)``: a boolean per image and the confident class of each image (-1 when it
        has none).
    """
    given = np.asarray(given)
    suggested = confident_classes(probs, class_thresholds(probs, given))
    flagged = (suggested >= 0) & (suggested != given) & (given >= 0)
    return flagged, suggested


def suggestions(probs: Array, given: Array) -> tuple[Array, Array, Array]:
    """The confident-learning issues, and the class to suggest for every image whose label looks wrong.

    The suggestion is the confident class of a flagged image (:func:`label_issues`), else the likeliest
    class when it is not the labeled one (#1936: an image high in the list because the estimate prefers
    another class must show that class, even when no class reaches its confident-learning threshold).

    Args:
        probs: Probabilities, ``(images, classes)``.
        given: Labeled class of each image, as a column of ``probs`` (-1: not a class of the model).

    Returns:
        ``(flagged, suggested, confidence)``: a boolean per image, the suggested class (-1 when the likeliest
        class is the labeled one) and the probability of that class (0 without a suggestion).
    """
    given = np.asarray(given)
    flagged, confident = label_issues(probs, given)
    best = probs.argmax(axis=1)
    suggested = np.where(flagged, confident, np.where(best != given, best, -1))
    confidence = np.where(suggested >= 0, probs[np.arange(len(probs)), np.maximum(suggested, 0)], 0.0)
    return flagged, suggested, confidence


def labeled_shares(probs: Array, given: Array) -> list[float | None]:
    """The probability each image gets for the class it is labeled with (#3991).

    Args:
        probs: Probabilities, ``(images, classes)``.
        given: Labeled class of each image, as a column of ``probs`` (-1: not a class of the model).

    Returns:
        One probability per image, rounded to 6 digits (None when the labeled class is not the model's).
    """
    given = np.asarray(given)
    picked = probs[np.arange(len(probs)), np.maximum(given, 0)]
    return [round(float(p), 6) if g >= 0 else None for p, g in zip(picked, given, strict=True)]
