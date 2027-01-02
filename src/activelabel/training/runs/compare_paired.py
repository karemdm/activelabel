"""Two runs scored on the same test images: is B better than A? (paired bootstrap and McNemar).

Two separate 95 % intervals that overlap say little about the difference: both come from the same test
images, so the errors of the two models are correlated. The difference is measured instead with a **paired**
bootstrap: each draw takes the same test images (with replacement) for both runs, the main test metric of each
run is computed on it from the statistics the worker kept per image (``test_images.json``,
:mod:`activelabel.training.workers.metric_ci`), and the 95 % interval of B - A decides:

- ``better``: the whole interval is above 0 (below 0 for a metric where lower is better);
- ``worse``: the whole interval is on the other side;
- ``no_clear_difference``: the interval contains 0.

The draws are those of the interval of each run (same seed, same number of draws), so the two agree.
Classification adds the exact two-sided McNemar test on the discordant images (right for one run, wrong for
the other) as a confirmation; as in Continuous Learning, ``better`` (or ``worse``) also needs at least
:data:`DISCORDANT_FLOOR` discordant images in its favour, or it is held back as ``no_clear_difference`` with
``blocked`` true.

The runs are paired only when they were trained on the same dataset version, fold and fingerprint and their
kept truth is the same image by image (the order of the test images is the version's). Otherwise, or without
the statistics, the answer says why there is no verdict.
"""

from __future__ import annotations

from collections.abc import Callable
from functools import partial
from math import comb
from typing import Any

import numpy as np

from activelabel.core.storage import read_json
from activelabel.training.catalog.types import lower_is_better
from activelabel.training.runs.store import RunStore
from activelabel.training.workers import metric_ci
from activelabel.training.workers.classification_eval import accuracy, macro_f1
from activelabel.training.workers.segmentation_eval import miou, pixel_accuracy

BETTER = "better"
WORSE = "worse"
NO_CLEAR_DIFFERENCE = "no_clear_difference"
UNAVAILABLE = "unavailable"
DISCORDANT_FLOOR = 6  # images right for one run only, needed for a verdict that is not "no clear difference"

Statistic = Callable[[np.ndarray], float | None]


def _classification(stats: dict[str, Any], metric: str, classes: int) -> tuple[Statistic, Any] | None:
    """The statistic of a classification run and the truth it was drawn from.

    Args:
        stats: ``{truth, predicted}`` of each test image.
        metric: ``accuracy`` or ``macro_f1``.
        classes: number of classes.

    Returns:
        ``(statistic, truth)``, or None for another metric.
    """
    if metric not in ("accuracy", "macro_f1"):
        return None
    truth = np.asarray(stats["truth"], dtype=np.int64)
    predicted = np.asarray(stats["predicted"], dtype=np.int64)
    averaged = metric == "macro_f1"
    required = np.unique(truth) if averaged else np.zeros(0, dtype=np.int64)
    score = macro_f1 if averaged else accuracy
    return partial(metric_ci._matrix_statistic, truth, predicted, classes, required, score), truth.tolist()


def _semantic(stats: dict[str, Any], metric: str) -> tuple[Statistic, Any] | None:
    """The statistic of a semantic segmentation run and the true pixels of each class in each image.

    Args:
        stats: ``{matrices}``, the ``[true][predicted]`` pixel counts of each test image.
        metric: ``miou`` or ``pixel_accuracy``.

    Returns:
        ``(statistic, truth)``, or None for another metric or damaged statistics.
    """
    stack = np.asarray(stats.get("matrices"), dtype=np.int64)
    if metric not in ("miou", "pixel_accuracy") or stack.ndim != 3:
        return None
    support = stack.sum(axis=2)
    averaged = metric == "miou"
    required = np.where(support[:, 1:].sum(axis=0) > 0)[0] + 1 if averaged else np.zeros(0, dtype=np.int64)
    score = miou if averaged else pixel_accuracy
    return partial(metric_ci._segmentation_statistic, stack, support, required, score), support.tolist()


def _detection(stats: dict[str, Any], metric: str) -> tuple[Statistic, Any] | None:
    """The statistic of a detection run (the mAP at IoU 0.5) and the objects of each class in each image.

    Args:
        stats: ``{metric, images, classes}`` (see ``metric_ci.detection_ci``).
        metric: the metric of the run's interval; it must be the one of the statistics.

    Returns:
        ``(statistic, truth)``, or None for another metric or no class with objects.
    """
    if metric != stats.get("metric") or not stats.get("classes"):
        return None
    classes = [
        (
            np.asarray(c["gt"], dtype=np.int64),
            np.asarray(c["image"], dtype=np.int64),
            np.asarray(c["scores"], dtype=np.float64),
            np.asarray(c["hits"], dtype=bool),
        )
        for c in stats["classes"].values()
    ]
    truth = {name: list(c["gt"]) for name, c in sorted(stats["classes"].items())}
    return partial(metric_ci._detection_statistic, classes, int(stats["images"])), truth


def statistic_of(stats: dict[str, Any], metric: str, classes: int) -> tuple[int, Statistic, Any] | None:
    """What a run's kept statistics give for the paired bootstrap.

    Args:
        stats: the content of ``test_images.json``.
        metric: the metric of the run's test interval.
        classes: number of classes of the test results (classification).

    Returns:
        ``(images, statistic, truth)``: the number of test images, the metric of a draw from its
        images (None when the draw is discarded) and the truth that must be the same in both runs; None when
        the task or metric has no paired comparison (regression, keypoints).
    """
    task = stats.get("task")
    if task == "classification":
        found = _classification(stats, metric, classes)
        images = len(stats.get("truth") or [])
    elif task == "semantic":
        found = _semantic(stats, metric)
        images = len(stats.get("matrices") or [])
    elif task == "detection":
        found = _detection(stats, metric)
        images = int(stats.get("images") or 0)
    else:
        return None
    return None if found is None else (images, *found)


def paired_bootstrap(
    images: int,
    first: Statistic,
    second: Statistic,
    resamples: int = metric_ci.RESAMPLES,
    seed: int = metric_ci.SEED,
) -> dict[str, Any] | None:
    """The difference ``second - first`` with the percentile interval of the same draws for both.

    Args:
        images: number of test images (the same in both runs).
        first: the statistic of run A.
        second: the statistic of run B.
        resamples: number of draws.
        seed: seed of the draws (the one of each run's own interval).

    Returns:
        ``{value, low, high, level, resamples, discarded, seed, images}``; None with under two images, when
        fewer than half of the draws could be kept, or when a run has no value on all its images.
    """
    if images < 2:
        return None
    whole = np.arange(images)
    a, b = first(whole), second(whole)
    if a is None or b is None:
        return None
    rng = np.random.default_rng(seed)
    kept: list[float] = []
    for _ in range(resamples):
        idx = rng.integers(0, images, images)
        da, db = first(idx), second(idx)
        if da is not None and db is not None and np.isfinite(da) and np.isfinite(db):
            kept.append(float(db) - float(da))
    if len(kept) < resamples * metric_ci.MIN_KEPT:
        return None
    tail = (1.0 - metric_ci.LEVEL) / 2 * 100
    low, high = np.percentile(kept, [tail, 100 - tail])
    return {
        "value": float(b) - float(a),
        "low": float(low),
        "high": float(high),
        "level": metric_ci.LEVEL,
        "resamples": resamples,
        "discarded": resamples - len(kept),
        "seed": seed,
        "images": images,
    }


def verdict_of(low: float, high: float, lower: bool = False) -> str:
    """Decide from the interval of the difference B - A.

    Args:
        low: its lower bound.
        high: its upper bound.
        lower: whether a lower value of the metric is better (an error).

    Returns:
        ``better``, ``worse`` or ``no_clear_difference`` (for B).
    """
    if low > 0:
        return WORSE if lower else BETTER
    if high < 0:
        return BETTER if lower else WORSE
    return NO_CLEAR_DIFFERENCE


def mcnemar_exact(b_only: int, a_only: int) -> float:
    """The exact two-sided p-value of the McNemar test.

    Under "no difference" each discordant image is as likely to favour A as B, so the smaller count follows a
    binomial with one half.

    Args:
        b_only: images right for B and wrong for A.
        a_only: images right for A and wrong for B.

    Returns:
        The p-value in [0, 1]; 1.0 when no image is discordant.
    """
    total = b_only + a_only
    if total == 0:
        return 1.0
    tail = sum(comb(total, k) for k in range(min(b_only, a_only) + 1))
    return min(1.0, 2 * tail / (1 << total))  # integers divide exactly; a float of 2**total overflows


def discordant(first: dict[str, Any], second: dict[str, Any]) -> dict[str, Any]:
    """The test images one classification run got right and the other wrong, with the McNemar p-value.

    Args:
        first: the statistics of run A (``truth``, ``predicted``).
        second: the statistics of run B (same truth).

    Returns:
        ``{b_only, a_only, floor, p_value}``.
    """
    rows = list(zip(first["truth"], first["predicted"], second["predicted"], strict=True))
    b_only = sum(1 for t, a, b in rows if b == t and a != t)
    a_only = sum(1 for t, a, b in rows if a == t and b != t)
    return {
        "b_only": b_only,
        "a_only": a_only,
        "floor": DISCORDANT_FLOOR,
        "p_value": mcnemar_exact(b_only, a_only),
    }


def guarded(verdict: str, pairs: dict[str, Any]) -> tuple[str, bool]:
    """Hold back a verdict that too few discordant images support.

    Args:
        verdict: the verdict of the interval.
        pairs: ``{b_only, a_only}``, the images right for one run only.

    Returns:
        The verdict (``no_clear_difference`` when held back) and whether it was held back.
    """
    if verdict == BETTER and int(pairs["b_only"]) < DISCORDANT_FLOOR:
        return NO_CLEAR_DIFFERENCE, True
    if verdict == WORSE and int(pairs["a_only"]) < DISCORDANT_FLOOR:
        return NO_CLEAR_DIFFERENCE, True
    return verdict, False


def _side(store: RunStore, number: int) -> dict[str, Any]:
    """What the comparison reads of one run.

    Args:
        store: the run store.
        number: the run.

    Returns:
        ``{data, metric, classes, stats}``: its training data, the metric of its test interval (without
        one, the metric its statistics or results name; empty when none does), the number of classes of its
        test results and its kept statistics (None without them).

    Raises:
        RunNotFound: unknown run.
    """
    try:
        config = store.config(number)
    except (OSError, ValueError):  # an unreadable config.yaml: nothing to pair
        return {"data": None, "metric": "", "classes": 0, "stats": None}
    results = store.results(number) or {}
    test = results.get("test") or {}
    stats = read_json(store.path(number) / metric_ci.STATS_FILE) or None
    # a test part too small for an interval has none: then the metric its statistics or results name
    metric = (test.get("ci") or {}).get("metric") or (stats or {}).get("metric") or results.get("selection")
    return {
        "data": (config.dataset, config.fold, config.dataset_fingerprint),
        "metric": str(metric or results.get("metric") or ""),
        "classes": len(test.get("classes") or []),
        "stats": stats,
    }


def compare_runs(store: RunStore, a: int, b: int) -> dict[str, Any]:
    """Compare run ``b`` with run ``a`` on their common test images.

    Args:
        store: the run store of the project.
        a: the run compared against.
        b: the run judged.

    Returns:
        ``{a, b, metric, verdict, ...}``. With a verdict: ``difference`` (see :func:`paired_bootstrap`),
        ``lower`` (lower is better), ``blocked`` and, for classification, ``discordant`` (see
        :func:`discordant`). Without one, ``verdict`` is ``unavailable`` and ``reason`` says why:
        ``no_stats`` (a run kept no statistics per image, or its task has no paired comparison),
        ``other_data`` (other version, fold or images), ``other_metric`` or ``too_small`` (too few test images
        for an interval).

    Raises:
        RunNotFound: unknown run.
    """
    first, second = _side(store, a), _side(store, b)
    out: dict[str, Any] = {"a": a, "b": b, "metric": first["metric"] or second["metric"]}

    if first["data"] != second["data"]:
        return {**out, "verdict": UNAVAILABLE, "reason": "other_data"}
    if not (first["stats"] and second["stats"] and first["metric"] and second["metric"]):
        return {**out, "verdict": UNAVAILABLE, "reason": "no_stats"}
    if first["metric"] != second["metric"]:
        return {**out, "verdict": UNAVAILABLE, "reason": "other_metric"}
    sa = statistic_of(first["stats"], first["metric"], first["classes"])
    sb = statistic_of(second["stats"], second["metric"], second["classes"])
    if sa is None or sb is None:
        return {**out, "verdict": UNAVAILABLE, "reason": "no_stats"}
    if sa[0] != sb[0] or sa[2] != sb[2] or first["classes"] != second["classes"]:
        return {**out, "verdict": UNAVAILABLE, "reason": "other_data"}
    difference = paired_bootstrap(sa[0], sa[1], sb[1])
    if difference is None:
        return {**out, "verdict": UNAVAILABLE, "reason": "too_small"}
    lower = lower_is_better(first["metric"])
    verdict, blocked = verdict_of(difference["low"], difference["high"], lower), False
    if first["stats"].get("task") == "classification":
        out["discordant"] = discordant(first["stats"], second["stats"])
        verdict, blocked = guarded(verdict, out["discordant"])
    return {**out, "verdict": verdict, "blocked": blocked, "lower": lower, "difference": difference}
