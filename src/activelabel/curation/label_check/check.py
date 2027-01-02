"""The label check of a project (#881, #900): the numbers of each image from a model's predictions.

Own implementation, with no FiftyOne: a classification is scored by
:mod:`activelabel.curation.label_check.scores` (mistakenness, hardness and confident learning) and images with
objects by :mod:`activelabel.curation.label_check.objects` (missing, spurious and wrong-class objects by IoU
matching). The row of an image, as saved in ``mistakenness.json``:

- ``mistakenness``: how likely the labels are wrong, 0..1 (:data:`label_objects.NO_MATCH` when no object has
  a detection to compare with);
- ``missing`` and ``spurious``: counts of objects (0 for a classification);
- ``hardness``: how undecided the model is, only with the model's logits (else None);
- ``issue``, ``suggested`` and ``confidence`` (classification): whether confident learning finds the label to
  be an error, the class to suggest instead (its confident class, else the likeliest one when it is not the
  labeled one, #1936) and the probability of that class; ``own`` is the probability of the labeled class
  (#3991, None when the model does not have it); ``issue`` is None when it was not computed (no logits);
- ``wrong_class`` and ``objects`` (objects): the count of wrong-class labels and the flagged objects
  (``label_objects.check_image``).

Results saved before this implementation have the first four keys only: readers must not assume the others.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from activelabel.curation.label_check import objects as label_objects
from activelabel.curation.label_check import scores as label_scores
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

DIGITS = 6
#: A mistakenness (0..1) from which the label of an image looks wrong.
SUSPICIOUS_MISTAKENNESS = 0.5


def _given(truth: dict[str, list[Label]], ids: list[str], classes: list[str | None]) -> Any:
    """The class each image is labeled with, as an index of ``classes`` (-1 when it is not one of them).

    Args:
        truth: Image id to its labels.
        ids: The images, in order.
        classes: The names of the model's classes in the order of its outputs (None: not a project class).

    Returns:
        One index per image.
    """
    index = {name: i for i, name in enumerate(classes) if name is not None}
    return np.array([index.get(truth[i][0].label, -1) if truth[i] else -1 for i in ids], dtype=int)


def classification_rows(
    truth: dict[str, list[Label]],
    logits: dict[str, list[float]],
    classes: list[str | None],
) -> dict[str, dict[str, Any]]:
    """The rows of a classification checked with the model's raw outputs.

    Args:
        truth: Image id to its labels (the class of the image is the first one).
        logits: Image id to the raw output of each class of the model.
        classes: The names of the model's classes, in the order of the outputs (None for a class the project
            no longer has).

    Returns:
        Image id to its row, for the labeled images whose best class is one of the project's.
    """
    ids = sorted(i for i in logits if truth.get(i) and len(logits[i]) == len(classes))
    if not ids:
        return {}
    values = np.array([logits[i] for i in ids], dtype=float)
    given = _given(truth, ids, classes)
    mistakes = label_scores.mistakenness_from_logits(values, given)
    hard = label_scores.hardness(values)
    probs = label_scores.softmax(values)
    flagged, suggested, confidence = label_scores.suggestions(probs, given)
    own = label_scores.labeled_shares(probs, given)
    best = values.argmax(axis=1)
    return {
        i: {
            "mistakenness": round(float(mistakes[n]), DIGITS),
            "missing": 0,
            "spurious": 0,
            "hardness": round(float(hard[n]), DIGITS),
            "issue": bool(flagged[n]),
            "suggested": classes[suggested[n]] if suggested[n] >= 0 else None,
            "confidence": round(float(confidence[n]), DIGITS),
            "own": own[n],
        }
        for n, i in enumerate(ids)
        if classes[best[n]] is not None  # a best class the project no longer has says nothing of its labels
    }


def classification_rows_from_labels(
    truth: dict[str, list[Label]], predictions: dict[str, list[Label]]
) -> dict[str, dict[str, Any]]:
    """The rows of a classification checked with the model's best class and its confidence only.

    Args:
        truth: Image id to its labels (the class of the image is the first one).
        predictions: Image id to the model's labels, each with a ``score``.

    Returns:
        Image id to its row (no ``hardness``, ``issue`` None), for the labeled images the model gave a class.
    """
    best = {
        i: max(found, key=lambda lb: lb.score or 0.0)
        for i, found in predictions.items()
        if found and truth.get(i)
    }
    ids = sorted(best)
    if not ids:
        return {}
    index: dict[str, int] = {}
    for name in [truth[i][0].label for i in ids] + [best[i].label for i in ids]:
        index.setdefault(name, len(index))
    mistakes = label_scores.mistakenness_from_labels(
        [index[best[i].label] for i in ids],
        [best[i].score or 0.0 for i in ids],
        np.array([index[truth[i][0].label] for i in ids]),
    )
    return {
        i: {
            "mistakenness": round(float(mistakes[n]), DIGITS),
            "missing": 0,
            "spurious": 0,
            "hardness": None,
            "issue": None,
            "suggested": None,
        }
        for n, i in enumerate(ids)
    }


def object_rows(
    task: Task, truth: dict[str, list[Label]], predictions: dict[str, list[Label]]
) -> dict[str, dict[str, Any]]:
    """The rows of a project with objects.

    Args:
        task: ``detection``, ``segmentation`` or ``keypoints``.
        truth: Image id to its labels.
        predictions: Image id to the model's detections (an image the model found nothing in has an empty
            list: all its labels are then spurious).

    Returns:
        Image id to its row, for the labeled images the model looked at.
    """
    return {
        i: {**label_objects.check_image(task, found, truth[i]), "hardness": None}
        for i, found in sorted(predictions.items())
        if truth.get(i)
    }


def score(
    task: Task,
    truth: dict[str, list[Label]],
    predictions: dict[str, list[Label]],
    logits: dict[str, list[float]] | None = None,
    classes: list[str | None] | None = None,
) -> dict[str, dict[str, Any]]:
    """The row of every labeled image the model looked at.

    Args:
        task: The task of the project.
        truth: Image id to its labels.
        predictions: Image id to the model's labels (each with a ``score``).
        logits: For a classification, image id to the model's raw outputs (used instead of the labels).
        classes: The model's classes, in the order of the logits (needed with ``logits``).

    Returns:
        Image id to its row (see the module).
    """
    if task is not Task.CLASSIFICATION:
        return object_rows(task, truth, predictions)
    if logits and classes is not None:
        return classification_rows(truth, logits, classes)
    return classification_rows_from_labels(truth, predictions)


def is_suspect(row: Any) -> bool:
    """Whether a row of the label check puts its image under suspicion.

    Args:
        row: The row of one image in ``mistakenness.json`` (older checks have only ``mistakenness``,
            ``missing`` and ``spurious``).

    Returns:
        True for a mistakenness of at least the threshold, an issue, or a missing or spurious object.
    """
    if not isinstance(row, dict):
        return False
    return bool(
        (row.get("mistakenness") or 0) >= SUSPICIOUS_MISTAKENNESS
        or row.get("issue")
        or (row.get("missing") or 0) > 0
        or (row.get("spurious") or 0) > 0
    )
