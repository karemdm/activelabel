"""95 % confidence interval of the main test metric, by bootstrap of the test images (#964).

The test part is drawn again with replacement ``RESAMPLES`` times (fixed seed: the same results give the same
interval), the metric is computed on each draw from the statistics the worker kept per image, and the interval
is the 2.5th and 97.5th percentiles of those values. It measures how much the metric depends on which images
happen to be in the test part, not how much it varies between trainings with other seeds.

A draw that loses a class the metric averages over (a class of the test part with no image in the draw) would
measure another thing: it is discarded and counted. Detection gives the mAP at IoU 0.5 only, from the
detections and objects of each image, without running the whole COCO evaluation on every draw.

Standalone like the workers: it imports only the standard library, numpy and the sibling ``coco_metrics.py``,
so it runs in the training environment (which has no ActiveLabel).
"""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np

try:
    from activelabel.training.workers.coco_metrics import average_precision
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    from coco_metrics import average_precision  # type: ignore[no-redef]

RESAMPLES = 200
SEED = 0
LEVEL = 0.95
#: the per-image statistics of the test part, next to ``results.json``
STATS_FILE = "test_images.json"
#: below this share of kept draws there is no interval (the test part is too small for the metric)
MIN_KEPT = 0.5

Statistic = Callable[[np.ndarray], float | None]


def bootstrap(
    images: int, statistic: Statistic, metric: str, resamples: int = RESAMPLES, seed: int = SEED
) -> dict[str, Any] | None:
    """The percentile interval of a statistic over draws of the images with replacement.

    Args:
        images: number of images of the test part.
        statistic: the metric of a draw, from the indices of its images (with repetitions); None when the draw
            must be discarded (it lost a class).
        metric: the name of the metric (kept in the result: the interval belongs to it).
        resamples: number of draws.
        seed: seed of the draws.

    Returns:
        ``{metric, level, low, high, resamples, discarded, seed, images}``, or None with fewer than two images
        or when fewer than half of the draws could be kept.
    """
    if images < 2:
        return None
    rng = np.random.default_rng(seed)
    kept: list[float] = []
    for _ in range(resamples):
        value = statistic(rng.integers(0, images, images))
        if value is not None and np.isfinite(value):
            kept.append(float(value))
    if len(kept) < resamples * MIN_KEPT:
        return None
    tail = (1.0 - LEVEL) / 2 * 100
    low, high = np.percentile(kept, [tail, 100 - tail])
    return {
        "metric": metric,
        "level": LEVEL,
        "low": float(low),
        "high": float(high),
        "resamples": resamples,
        "discarded": resamples - len(kept),
        "seed": seed,
        "images": images,
    }


def _matrix_statistic(
    truth: np.ndarray,
    predicted: np.ndarray,
    n_classes: int,
    required: np.ndarray,
    score: Callable[[list[list[int]]], float],
    idx: np.ndarray,
) -> float | None:
    """A classification metric of one draw, from its confusion matrix.

    Args:
        truth: true class of each image.
        predicted: predicted class of each image.
        n_classes: number of classes.
        required: the classes the draw must keep (empty: none).
        score: the worker's metric of a confusion matrix ``[true][predicted]``.
        idx: the images of the draw.

    Returns:
        The metric, or None when the draw lost a required class.
    """
    t, p = truth[idx], predicted[idx]
    if len(required) and not np.isin(required, t).all():
        return None
    matrix = np.zeros((n_classes, n_classes), dtype=np.int64)
    np.add.at(matrix, (t, p), 1)
    return score(matrix.tolist())


def classification_ci(
    truth: Sequence[int],
    predicted: Sequence[int],
    n_classes: int,
    metric: str,
    score: Callable[[list[list[int]]], float],
    averaged: bool,
) -> dict[str, Any] | None:
    """The interval of a classification metric.

    Args:
        truth: true class of each test image.
        predicted: predicted class of each test image.
        n_classes: number of classes.
        metric: its name (``accuracy``, ``macro_f1``).
        score: the worker's metric of a confusion matrix.
        averaged: whether the metric averages over the classes (a draw that loses one is discarded).

    Returns:
        See :func:`bootstrap`.
    """
    t, p = np.asarray(truth, dtype=np.int64), np.asarray(predicted, dtype=np.int64)
    required = np.unique(t) if averaged else np.zeros(0, dtype=np.int64)
    return bootstrap(len(t), partial(_matrix_statistic, t, p, n_classes, required, score), metric)


def segmentation_ci(
    matrices: Sequence[Sequence[Sequence[int]]],
    metric: str,
    score: Callable[[list[list[int]]], float],
    averaged: bool,
) -> dict[str, Any] | None:
    """The interval of a semantic segmentation metric, from the pixel confusion matrix of each image.

    Args:
        matrices: ``[true][predicted]`` pixel counts of each test image (the background at index 0).
        metric: its name (``miou``, ``pixel_accuracy``).
        score: the worker's metric of a confusion matrix.
        averaged: whether the metric averages over the object classes (a draw that loses one is discarded).

    Returns:
        See :func:`bootstrap`.
    """
    stack = np.asarray(matrices, dtype=np.int64)
    if stack.ndim != 3:
        return None
    support = stack.sum(axis=2)  # (images, classes): true pixels of each class in each image
    required = np.where(support[:, 1:].sum(axis=0) > 0)[0] + 1 if averaged else np.zeros(0, dtype=np.int64)
    return bootstrap(len(stack), partial(_segmentation_statistic, stack, support, required, score), metric)


def _segmentation_statistic(
    stack: np.ndarray,
    support: np.ndarray,
    required: np.ndarray,
    score: Callable[[list[list[int]]], float],
    idx: np.ndarray,
) -> float | None:
    """A segmentation metric of one draw, from the sum of its images' matrices.

    Args:
        stack: ``(images, classes, classes)`` pixel counts.
        support: ``(images, classes)`` true pixels.
        required: the classes the draw must keep.
        score: the worker's metric of a confusion matrix.
        idx: the images of the draw.

    Returns:
        The metric, or None when the draw lost a required class.
    """
    if len(required) and not (support[idx][:, required].sum(axis=0) > 0).all():
        return None
    return score(stack[idx].sum(axis=0).tolist())


def regression_ci(
    truth: Sequence[Sequence[float | None]],
    predicted: Sequence[Sequence[float]],
    metric: str,
    score: Callable[[list[Sequence[float | None]], list[Sequence[float]]], float | None],
) -> dict[str, Any] | None:
    """The interval of a regression metric.

    Args:
        truth: real values of each test image (None where a target has no value).
        predicted: predictions of each test image.
        metric: its name (``rmse``, ``mae``, ``r2`` or their ``_norm`` means over the targets).
        score: the worker's metric of ``(truth, predicted)`` rows.

    Returns:
        See :func:`bootstrap`; a draw where a target with values has none is discarded, and for ``r2`` also a
        draw where a target whose values vary in the test part has only one value (its R² is not defined
        there, #4316).
    """
    rows, preds = list(truth), list(predicted)
    known = np.array([[v is not None for v in row] for row in rows], dtype=bool).reshape(len(rows), -1)
    values = np.array([[0.0 if v is None else float(v) for v in row] for row in rows], dtype=float)
    values = values.reshape(known.shape)
    required = known.any(axis=0)
    varying = _varies(values, known) if metric == "r2" else np.zeros_like(required)
    need = (rows, preds, known, values, required, varying)
    return bootstrap(len(rows), partial(_regression_statistic, need, score), metric)


def _varies(values: np.ndarray, known: np.ndarray) -> np.ndarray:
    """Which targets take more than one value.

    Args:
        values: ``(images, targets)``: the real values (anything where there is none).
        known: ``(images, targets)``: where an image has a value.

    Returns:
        ``(targets,)`` booleans.
    """
    low = np.where(known, values, np.inf).min(axis=0, initial=np.inf)
    high = np.where(known, values, -np.inf).max(axis=0, initial=-np.inf)
    return high > low


def _regression_statistic(
    need: tuple[Any, ...],
    score: Callable[[list[Sequence[float | None]], list[Sequence[float]]], float | None],
    idx: np.ndarray,
) -> float | None:
    """A regression metric of one draw.

    Args:
        need: the real values of each image, its predictions, where an image has a value and the values as
            ``(images, targets)`` arrays, the targets with values in the test part and the ones that must
            still vary in the draw (see :func:`regression_ci`).
        score: the worker's metric of ``(truth, predicted)`` rows.
        idx: the images of the draw.

    Returns:
        The metric, or None when a target with values has none in the draw, a target that must vary does
        not, or the metric is not defined (an R² without a target that varies).
    """
    rows, preds, known, values, required, varying = need
    if not (known[idx].any(axis=0) | ~required).all():
        return None
    if varying.any() and not (_varies(values[idx], known[idx]) | ~varying).all():
        return None
    return score([rows[i] for i in idx], [preds[i] for i in idx])


def detection_ci(hits: dict[str, Any] | None) -> dict[str, Any] | None:
    """The interval of the mAP at IoU 0.5, from the detections and objects of each image.

    Args:
        hits: ``coco_metrics.DetectionEvaluation.image_hits``: ``metric``, ``images``, and per class with
            objects ``gt`` (objects per image) with its detections' ``image``, ``scores`` and ``hits``.

    Returns:
        See :func:`bootstrap`; a draw where a class with objects has none is discarded.
    """
    if not hits or not hits.get("classes"):
        return None
    classes = _class_arrays(hits["classes"])
    images = int(hits["images"])
    return bootstrap(
        images, partial(_detection_statistic, classes, images), str(hits.get("metric") or "map50")
    )


def _class_arrays(per_class: dict[str, Any]) -> list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
    """The detections and objects of each class with objects, as arrays.

    Args:
        per_class: ``{class: {gt, image, scores, hits}}`` (``coco_metrics.APAccumulator.image_hits``).

    Returns:
        Per class, ``(objects per image, image of each detection, scores, hits)``.
    """
    return [
        (
            np.asarray(c["gt"], dtype=np.int64),
            np.asarray(c["image"], dtype=np.int64),
            np.asarray(c["scores"], dtype=np.float64),
            np.asarray(c["hits"], dtype=bool),
        )
        for c in per_class.values()
    ]


def detection_cis(kinds: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """The intervals of the mAP50 and the mAP50-95 of a part, by metric (the validation part, #4235).

    The images are drawn again as for :func:`detection_ci`; the mAP50-95 of a draw is the mean of its mAP at
    each IoU threshold, as COCO averages it. The Continuous Learning gives both with their interval
    (``ml/measure/boxes.py``).

    Args:
        kinds: ``coco_metrics.DetectionEvaluation.threshold_hits``: per kind of object, ``prefix`` (``mask_``,
            ``kp_``), ``images``, ``ious`` and, per threshold, the hits of each class with objects.

    Returns:
        ``{"map50": interval, "map50_95": interval, "mask_map50": ...}``, without the ones that have no
        interval.
    """
    found: dict[str, dict[str, Any]] = {}
    for kind in kinds:
        if not kind.get("thresholds") or not kind["thresholds"][0]:
            continue
        images = int(kind["images"])
        levels = [_class_arrays(per_class) for per_class in kind["thresholds"]]
        at50 = levels[[float(t) for t in kind["ious"]].index(0.5)]
        prefix = str(kind.get("prefix") or "")
        for metric, chosen in ((f"{prefix}map50", [at50]), (f"{prefix}map50_95", levels)):
            ci = bootstrap(images, partial(_levels_statistic, chosen, images), metric)
            if ci:
                found[metric] = ci
    return found


def _levels_statistic(
    levels: list[list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]], images: int, idx: np.ndarray
) -> float | None:
    """The mean over IoU thresholds of the mAP of one draw.

    Args:
        levels: per IoU threshold, the arrays of each class with objects (:func:`_class_arrays`).
        images: number of images of the part.
        idx: the images of the draw.

    Returns:
        The mean, or None when a class has no object in the draw.
    """
    values = []
    for classes in levels:
        value = _detection_statistic(classes, images, idx)
        if value is None:
            return None
        values.append(value)
    return float(np.mean(values))


def _detection_statistic(
    classes: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]], images: int, idx: np.ndarray
) -> float | None:
    """The mAP at IoU 0.5 of one draw: each image's detections and objects count as often as it is drawn.

    Args:
        classes: per class with objects, ``(objects per image, image of each detection, scores, hits)``.
        images: number of images of the test part.
        idx: the images of the draw.

    Returns:
        The mean AP over the classes, or None when a class has no object in the draw.
    """
    times = np.bincount(idx, minlength=images)  # how many times each image is in the draw
    aps = []
    for gt, image, scores, found in classes:
        n_gt = int((gt * times).sum())
        if n_gt == 0:
            return None
        repeat = times[image]
        aps.append(average_precision(np.repeat(scores, repeat), np.repeat(found, repeat), n_gt))
    return float(np.mean(aps))


def write_stats(out: Path, stats: dict[str, Any]) -> None:
    """Keep the per-image statistics of the test part next to ``results.json``.

    Args:
        out: the output folder of the training.
        stats: the statistics (``task`` and the lists the interval was drawn from).
    """
    (out / STATS_FILE).write_text(json.dumps(stats), encoding="utf-8")


def add_detection_ci(out: Path, test: dict[str, Any]) -> None:
    """Move the per-image detections of a test result to :data:`STATS_FILE` and add its interval.

    Args:
        out: the output folder of the training.
        test: the test scores of ``detection.evaluate`` or ``yolo_eval.evaluate_part`` called with
            ``keep_hits=True`` (``image_hits`` is taken out of them); ``ci`` is added when there is one.
    """
    hits = test.pop("image_hits", None)
    if not hits:
        return
    write_stats(out, {"task": "detection", **hits})
    ci = detection_ci(hits)
    if ci:
        test["ci"] = ci


def ratio(a: float, b: float) -> float:
    """``a / b``, or 0.0 when ``b`` is zero.

    Args:
        a: Numerator.
        b: Denominator.

    Returns:
        The quotient, or 0.0.
    """
    return a / b if b else 0.0
