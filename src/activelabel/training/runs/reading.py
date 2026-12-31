"""How a metric of a part reads: its value, its 95 % interval and the images it was measured on (#4102).

Every metric is shown with its interval and its n, as the Continuous Learning does ("0.78 (0.61 to 0.90), 24
images"). The interval is the bootstrap one the worker recorded for the main test metric (#964); an accuracy
without it gets the Wilson interval of the share of images right, the interval of a proportion (ported from
``ml/measure/measure.py`` ``wilson_interval`` of the Continuous Learning). Below :data:`FLOOR` images the
reading is ``short``: the screens say "Not enough data (n 8)" first and keep the value and its interval beside
it, and a list sorted by the value puts the run after the others.

A metric that is no share (the macro F1) has no Wilson interval; when a worker recorded no interval for it, a
classification part draws its images again from its confusion matrix (one image per count) to give it one
(#4235), as the Continuous Learning measures every number (``ml/measure/measure.py``: the percentile interval
of the resampled confusion matrices, the Wilson interval where the draws did not vary, ``steady_interval``).
The workers record ``cis``, an interval per metric, for the parts whose numbers come from more than a matrix.
"""

from __future__ import annotations

import math
from functools import lru_cache
from typing import Any

import numpy as np

from activelabel.training.workers import metric_ci

#: Fewer images than this and a value changes a lot with one image more or less (the screens' ``FLOOR``).
FLOOR = 10
#: The z of a two-sided 95 % interval.
Z95 = 1.959963984540054
#: The metrics that are a share of the images measured, so a Wilson interval fits them.
SHARES = frozenset({"accuracy"})
#: The classification metrics drawn again from the confusion matrix when no interval was recorded.
MATRIX_METRICS = ("macro_f1",)


def part_images(part: dict[str, Any] | None) -> int | None:
    """The images a part was measured on.

    Args:
        part: The results of a part (``val`` or ``test``).

    Returns:
        ``images`` when the worker wrote it, else the sum of the confusion matrix (one image per cell count),
        else ``None``. The matrix of a semantic segmentation counts pixels (``pixel_accuracy``): no n from it.
    """
    if not isinstance(part, dict):
        return None
    images = part.get("images")
    if isinstance(images, int) and not isinstance(images, bool):
        return images
    if "pixel_accuracy" in part:
        return None
    matrix = part.get("confusion_matrix")
    if isinstance(matrix, list) and all(isinstance(row, list) for row in matrix):
        return int(sum(v for row in matrix for v in row if isinstance(v, int | float)))
    return None


def wilson(share: float, n: int) -> tuple[float, float]:
    """The Wilson 95 % interval of a share measured on ``n`` items.

    Args:
        share: The share (0 to 1).
        n: How many items it was measured on (at least 1).

    Returns:
        ``(low, high)``, inside 0 to 1.
    """
    z2 = Z95 * Z95
    centre = (share + z2 / (2 * n)) / (1 + z2 / n)
    half = Z95 * math.sqrt(share * (1 - share) / n + z2 / (4 * n * n)) / (1 + z2 / n)
    return max(0.0, centre - half), min(1.0, centre + half)


def reading(part: dict[str, Any] | None, metric: str) -> dict[str, Any] | None:
    """How one metric of a part reads.

    Args:
        part: The results of a part.
        metric: The metric key.

    Returns:
        ``{value, n, low, high, interval, short, floor}``: ``interval`` is ``bootstrap``, ``wilson`` or
        ``None`` (no interval: ``low`` and ``high`` are ``None``); ``short`` when ``n`` is under
        :data:`FLOOR`. ``None`` when the part has no number for the metric.
    """
    value = (part or {}).get(metric)
    if not isinstance(value, int | float) or isinstance(value, bool) or not math.isfinite(value):
        return None
    n = part_images(part)
    ci = part_intervals(part).get(metric)
    low = high = kind = None
    if ci:
        low, high = float(ci["low"]), float(ci["high"])
        kind = "wilson" if ci.get("bound") == "wilson" else "bootstrap"
    elif metric in SHARES and n:
        low, high = wilson(min(1.0, max(0.0, float(value))), n)
        kind = "wilson"
    return {
        "value": float(value),
        "n": n,
        "low": low,
        "high": high,
        "interval": kind,
        "short": n is not None and n < FLOOR,
        "floor": FLOOR,
    }


def best_reading(results: dict[str, Any] | None, metric: str, value: float | None) -> dict[str, Any] | None:
    """How the best result of a run reads, from its validation part.

    Args:
        results: The ``results.json`` of the run.
        metric: The metric the run is selected by.
        value: The best value the list shows.

    Returns:
        The :func:`reading` of the validation part when it gives the same value, else ``None`` (a run over the
        folds shows a mean, which is not the value of one part).
    """
    found = reading((results or {}).get("val"), metric)
    if found is None or value is None or not math.isclose(found["value"], value, abs_tol=1e-9):
        return None
    return found


def _valid(ci: Any) -> bool:
    """Whether an interval has its two ends.

    Args:
        ci: The interval as recorded.

    Returns:
        True when ``low`` and ``high`` are numbers.
    """
    return isinstance(ci, dict) and all(
        isinstance(ci.get(k), int | float) and not isinstance(ci.get(k), bool) for k in ("low", "high")
    )


def part_intervals(part: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """The 95 % intervals of a part, by metric.

    Args:
        part: The results of a part.

    Returns:
        The intervals the worker recorded (``cis`` by metric and ``ci`` of the main test metric) and, for a
        classification part with a confusion matrix, the bootstrap of each of :data:`MATRIX_METRICS` it has no
        interval for.
    """
    if not isinstance(part, dict):
        return {}
    found = {k: v for k, v in (part.get("cis") or {}).items() if _valid(v)}
    ci = part.get("ci")
    if isinstance(ci, dict) and _valid(ci) and isinstance(ci.get("metric"), str):
        found.setdefault(ci["metric"], ci)
    matrix = part.get("confusion_matrix")
    for metric in MATRIX_METRICS:
        if metric in found or not isinstance(part.get(metric), int | float):
            continue
        if isinstance(matrix, list) and _square(matrix):
            drawn = matrix_interval(_frozen(matrix), metric)
            if drawn:
                found[metric] = drawn
    return found


def with_intervals(results: dict[str, Any] | None) -> dict[str, Any] | None:
    """The results with ``cis`` on their validation and test parts (:func:`part_intervals`).

    Args:
        results: The ``results.json`` of a run or a model.

    Returns:
        A copy whose ``val`` and ``test`` carry every interval they have, each with the ``part`` it was drawn
        from (the screens say which images were drawn again); ``None`` stays ``None``.
    """
    if not isinstance(results, dict):
        return results
    out = dict(results)
    for name in ("val", "test"):
        part = results.get(name)
        if isinstance(part, dict):
            cis = {metric: {**ci, "part": name} for metric, ci in part_intervals(part).items()}
            out[name] = {**part, "cis": cis} if cis else part
    return out


def _square(matrix: Any) -> bool:
    """Whether a confusion matrix is a square table of counts.

    Args:
        matrix: The ``confusion_matrix`` of a part.

    Returns:
        True for a non-empty list of rows as long as the list, all numbers.
    """
    return (
        isinstance(matrix, list)
        and bool(matrix)
        and all(isinstance(row, list) and len(row) == len(matrix) for row in matrix)
        and all(isinstance(v, int | float) and not isinstance(v, bool) for row in matrix for v in row)
    )


def _frozen(matrix: list[list[Any]]) -> tuple[tuple[int, ...], ...]:
    """A confusion matrix as a key of the cache.

    Args:
        matrix: The counts.

    Returns:
        The same counts as tuples of ints.
    """
    return tuple(tuple(int(v) for v in row) for row in matrix)


def macro_f1s(counts: np.ndarray, classes: np.ndarray) -> np.ndarray:
    """The macro F1 of many confusion matrices at once, as the worker's ``classification_eval.macro_f1``.

    Args:
        counts: ``(draws, k, k)`` confusion matrices ``[true][predicted]``.
        classes: The classes averaged over (those with images in the part).

    Returns:
        ``(draws,)`` the mean F1 over ``classes``.
    """
    tp = np.diagonal(counts, axis1=1, axis2=2).astype(np.float64)
    truth, given = counts.sum(axis=2), counts.sum(axis=1)
    with np.errstate(invalid="ignore", divide="ignore"):
        precision = np.where(given > 0, tp / given, 0.0)
        recall = np.where(truth > 0, tp / truth, 0.0)
        f1 = np.where(precision + recall > 0, 2 * precision * recall / (precision + recall), 0.0)
    return f1[:, classes].mean(axis=1)


@lru_cache(maxsize=256)
def matrix_interval(matrix: tuple[tuple[int, ...], ...], metric: str) -> dict[str, Any] | None:
    """The bootstrap interval of a classification metric, from the confusion matrix of its part.

    Drawing the images of the part again with replacement is drawing its cells again with the share of their
    counts: one multinomial draw per resample, with the worker's seed and number of draws
    (``workers/metric_ci.py``). A draw that loses a class of the part is discarded, as the worker does. Where
    the draws did not vary (every image right), the interval is the Wilson interval of the value over the
    images, as the Continuous Learning's ``steady_interval``.

    Args:
        matrix: The counts ``[true][predicted]``.
        metric: The metric (one of :data:`MATRIX_METRICS`).

    Returns:
        ``{metric, level, low, high, resamples, discarded, seed, images}`` (``bound: wilson`` where the draws
        did not vary), or None with fewer than two images or too few draws kept.
    """
    counts = np.asarray(matrix, dtype=np.int64)
    n, k = int(counts.sum()), len(counts)
    if n < 2 or metric not in MATRIX_METRICS:
        return None
    classes = np.where(counts.sum(axis=1) > 0)[0]
    rng = np.random.default_rng(metric_ci.SEED)
    draws = rng.multinomial(n, counts.ravel() / n, size=metric_ci.RESAMPLES).reshape(-1, k, k)
    kept = draws[(draws.sum(axis=2)[:, classes] > 0).all(axis=1)]
    if len(kept) < metric_ci.RESAMPLES * metric_ci.MIN_KEPT:
        return None
    values = macro_f1s(kept, classes)
    tail = (1.0 - metric_ci.LEVEL) / 2 * 100
    low, high = (float(v) for v in np.percentile(values, [tail, 100 - tail]))
    out = {
        "metric": metric,
        "level": metric_ci.LEVEL,
        "low": low,
        "high": high,
        "resamples": metric_ci.RESAMPLES,
        "discarded": metric_ci.RESAMPLES - len(kept),
        "seed": metric_ci.SEED,
        "images": n,
    }
    if abs(high - low) < 1e-12:
        point = float(macro_f1s(counts[None], classes)[0])
        out["low"], out["high"] = wilson(min(1.0, max(0.0, point)), n)
        out["bound"] = "wilson"
    return out
