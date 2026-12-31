"""Precision, recall and F1 of objects at a confidence threshold (#1761).

FiftyOne's ``evaluate_detections`` matches every stored prediction (a detector keeps them all, with no minimum
confidence, so that the mean average precision sees the whole precision x recall curve). Counted over all of
them, precision would be the share of right objects among up to a hundred guesses per image. Here the matches
are cut at one confidence: a prediction below it no longer counts, so its object (if it had one) becomes a
miss. Matching is greedy from the most confident prediction down, so the matches above the threshold are the
ones a run with only those predictions would make. The mAP stays the one of all predictions.

The threshold is the one the saved model pre-annotates with by default: the confidence of the best F1 on the
validation part of its training (``suggested_threshold``), else :data:`DEFAULT_THRESHOLD`; it is never chosen
on the evaluated images.
"""

from __future__ import annotations

from collections import Counter
from typing import Any

import numpy

from activelabel.core.optional import BaseClassificationResults
from activelabel.fiftyone_bridge.fields import GROUND_TRUTH
from activelabel.labels.tasks import Task

#: The threshold of a model whose validation suggested none (the default confidence of a pre-annotation).
DEFAULT_THRESHOLD = 0.25
#: The list of objects in a FiftyOne label of each task evaluated as objects.
ITEMS = {Task.DETECTION: "detections", Task.SEGMENTATION: "polylines"}


def cut_results(results: Any, threshold: float) -> Any:
    """The FiftyOne results with the predictions below ``threshold`` left out (their objects become misses).

    Args:
        results: The results of ``evaluate_detections`` (``ytrue``, ``ypred``, ``confs``, ``classes``,
            ``missing``).
        threshold: Lowest confidence a prediction needs to count.

    Returns:
        A ``BaseClassificationResults`` whose ``report`` and ``confusion_matrix`` are those of the predictions
        at or above the threshold; its classes are those still present in the ground truth or in those
        predictions (a class only guessed below the threshold would list an empty row and column).
    """
    ytrue, ypred = numpy.asarray(results.ytrue, dtype=object), numpy.asarray(results.ypred, dtype=object)
    given = results.confs if results.confs is not None else [None] * len(ytrue)
    confs = numpy.asarray([numpy.inf if c is None else float(c) for c in given], dtype=float)
    low = (ypred != results.missing) & (confs < threshold)
    ypred = numpy.where(low, results.missing, ypred)  # the object of a dropped prediction is missed
    keep = (ytrue != results.missing) | (ypred != results.missing)  # a dropped false positive is gone
    present = set(ytrue[keep].tolist()) | set(ypred[keep].tolist())
    return BaseClassificationResults(
        results.samples,
        results.config,
        results.key,
        ytrue[keep].tolist(),
        ypred[keep].tolist(),
        confs=numpy.where(numpy.isinf(confs), numpy.nan, confs)[keep].tolist(),
        classes=[c for c in results.classes if c in present],
        missing=results.missing,
    )


def image_counts(view: Any, task: Task, key: str, field: str, threshold: float) -> dict[str, list[int]]:
    """The right, wrong and missed objects of each image at a confidence threshold.

    Args:
        view: The evaluated samples (FiftyOne wrote ``tp``/``fp`` on each prediction and ``tp``/``fn`` on
            each object under ``key``).
        task: Task of the project (detection or segmentation).
        key: The evaluation key.
        field: The field of the predictions.
        threshold: Lowest confidence a prediction needs to count.

    Returns:
        Image id to ``[tp, fp, fn]``.
    """
    items = ITEMS[task]
    ids, confs, marks, truth = view.values(
        ["image_id", f"{field}.{items}.confidence", f"{field}.{items}.{key}", f"{GROUND_TRUTH}.{items}.{key}"]
    )
    out: dict[str, list[int]] = {}
    for image_id, conf, mark, real in zip(ids, confs, marks, truth, strict=True):
        kept = [m for c, m in zip(conf or [], mark or [], strict=True) if c is None or c >= threshold]
        right = kept.count("tp")
        out[str(image_id)] = [right, kept.count("fp"), len(real or []) - right]
    return out


def class_errors(view: Any, task: Task, key: str, field: str, threshold: float) -> dict[str, list[str]]:
    """The images with a missed object or a wrong prediction of each class, at a confidence threshold (#4107).

    FiftyOne matches an object only to a prediction of its class, so the misses of a class are its objects
    less the right predictions of that class, counted as in :func:`image_counts`.

    Args:
        view: The evaluated samples.
        task: Task of the project (detection or segmentation).
        key: The evaluation key.
        field: The field of the predictions.
        threshold: Lowest confidence a prediction needs to count.

    Returns:
        Class to the ids of its images with a mistake, the image with the most mistakes of that class first;
        a class with no mistake is left out.
    """
    items = ITEMS[task]
    columns = view.values(
        [
            "image_id",
            f"{field}.{items}.label",
            f"{field}.{items}.confidence",
            f"{field}.{items}.{key}",
            f"{GROUND_TRUTH}.{items}.label",
        ]
    )
    found: list[tuple[int, str, str]] = []
    for image_id, labels, confs, marks, real in zip(*columns, strict=True):
        wrong = Counter(str(label) for label in real or [])
        for label, conf, mark in zip(labels or [], confs or [], marks or [], strict=True):
            if conf is not None and conf < threshold:
                continue
            wrong[str(label)] += -1 if mark == "tp" else 1 if mark == "fp" else 0
        found += [(-count, str(image_id), label) for label, count in wrong.items() if count > 0]
    out: dict[str, list[str]] = {}
    for _, image_id, label in sorted(found):
        out.setdefault(label, []).append(image_id)
    return out


def _geometry(task: Task, raw: Any) -> dict[str, Any]:
    """The shape of one object as the labels API gives it: a relative ``bbox`` or ``polygons``.

    Args:
        task: Task of the project (detection or segmentation).
        raw: ``bounding_box`` of a detection, or the ``points`` (a list of rings) of a polyline.

    Returns:
        ``{"bbox": [...]}`` or ``{"polygons": [[[x, y], ...], ...]}``, coordinates rounded to four decimals.
    """
    if task is Task.DETECTION:
        return {"bbox": [round(float(v), 4) for v in raw or []]}
    return {"polygons": [[[round(float(x), 4), round(float(y), 4)] for x, y in ring] for ring in raw or []]}


def image_boxes(
    view: Any, task: Task, key: str, field: str, threshold: float
) -> dict[str, list[dict[str, Any]]]:
    """What the model got right and wrong on each image, object by object, at a confidence threshold (#2545).

    The counts match :func:`image_counts`: a prediction below ``threshold`` is not listed, and an object only
    matched by one of those is a miss. An object found is listed once, as the prediction that found it.

    Args:
        view: The images to read (FiftyOne wrote ``tp``/``fp`` and the matched object on each prediction and
            ``tp``/``fn`` and the matched prediction on each object under ``key``).
        task: Task of the project (detection or segmentation).
        key: The evaluation key.
        field: The field of the predictions.
        threshold: Lowest confidence a prediction needs to count.

    Returns:
        Image id to its objects, each ``{"status", "label", "score", "bbox" | "polygons"}``: ``status`` is
        ``tp`` (a prediction that found an object), ``fp`` (a prediction with no object) or ``fn`` (an object
        of the person that no prediction found, with no ``score``).
    """
    items = ITEMS[task]
    shape = "bounding_box" if task is Task.DETECTION else "points"
    mine, real = f"{field}.{items}", f"{GROUND_TRUTH}.{items}"
    columns = view.values(
        ["image_id"]
        + [f"{mine}.{n}" for n in ("label", "confidence", key, f"{key}_id", shape)]
        + [f"{real}.{n}" for n in ("id", "label", shape)]
    )
    out: dict[str, list[dict[str, Any]]] = {}
    for image_id, labels, confs, marks, matched, geo, ids, names, geos in zip(*columns, strict=True):
        found = {
            m
            for c, mark, m in zip(confs or [], marks or [], matched or [], strict=True)
            if mark == "tp" and (c is None or c >= threshold)
        }
        boxes = [
            {"status": "tp" if mark == "tp" else "fp", "label": label, "score": conf, **_geometry(task, g)}
            for label, conf, mark, g in zip(labels or [], confs or [], marks or [], geo or [], strict=True)
            if conf is None or conf >= threshold
        ]
        boxes += [
            {"status": "fn", "label": label, "score": None, **_geometry(task, g)}
            for i, label, g in zip(ids or [], names or [], geos or [], strict=True)
            if i not in found
        ]
        out[str(image_id)] = boxes
    return out


def totals(counts: dict[str, list[int]]) -> dict[str, Any]:
    """Precision, recall and F1 of all the images, with their counts.

    Args:
        counts: Image id to ``[tp, fp, fn]`` (:func:`image_counts`).

    Returns:
        ``{"precision", "recall", "f1", "tp", "fp", "fn"}``; a share with nothing to divide is 0.
    """
    tp, fp, fn = (sum(c[i] for c in counts.values()) for i in range(3))
    precision = round(tp / (tp + fp), 6) if tp + fp else 0.0
    recall = round(tp / (tp + fn), 6) if tp + fn else 0.0
    f1 = round(2 * precision * recall / (precision + recall), 6) if precision + recall else 0.0
    return {"precision": precision, "recall": recall, "f1": f1, "tp": tp, "fp": fp, "fn": fn}


def worst(counts: dict[str, list[int]], limit: int) -> list[str]:
    """The images with the most false positives and misses at the threshold.

    Args:
        counts: Image id to ``[tp, fp, fn]`` (:func:`image_counts`).
        limit: How many to list.

    Returns:
        At most ``limit`` image ids with a mistake, the worst first.
    """
    scored = sorted((-(fp + fn), i) for i, (_, fp, fn) in counts.items() if fp + fn)
    return [image_id for _, image_id in scored[:limit]]
