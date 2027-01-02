"""The scores of the image regression worker (``regression.py``).

MAE, RMSE and R² of each target and over all of them, the score that selects the best epoch (the errors
divided by the spread of each target when there are several), the predicted-vs-actual points kept for the
plot, the confidence interval of the test part and the one of every mean of the validation part.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from functools import partial
from pathlib import Path
from typing import Any

try:
    from activelabel.training.workers import metric_ci
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import metric_ci  # type: ignore[no-redef]


MAX_POINTS = 2000  # predicted-vs-actual pairs kept in results.json, over all targets


def _one_target(truth: list[float], predicted: list[float], spread: float = 1.0) -> dict[str, float | None]:
    """MAE, RMSE and R² of one target, and the errors divided by the target's spread.

    Args:
        truth: The real values.
        predicted: The predictions, in the same order.
        spread: The standard deviation of the target in the training part (1 when it does not vary).

    Returns:
        ``mae``, ``rmse``, ``r2``, ``count``, ``nmae`` and ``nrmse`` (MAE and RMSE divided by ``spread``,
        without unit), ``std_true`` and ``std_pred`` (standard deviation of the real values and of the
        predictions, for the quality alert of a model that predicts about one value); R² is None when the
        real values do not vary (it is not defined then, #4316) and all are 0 without values.
    """
    count = len(truth)
    if not count:
        return {
            "mae": 0.0,
            "rmse": 0.0,
            "r2": 0.0,
            "count": 0,
            "nmae": 0.0,
            "nrmse": 0.0,
            "std_true": 0.0,
            "std_pred": 0.0,
        }
    errors = [p - t for t, p in zip(truth, predicted, strict=True)]
    mean = sum(truth) / count
    total = sum((t - mean) ** 2 for t in truth)
    mean_pred = sum(predicted) / count
    squared = sum(e * e for e in errors)
    mae, rmse = sum(abs(e) for e in errors) / count, math.sqrt(squared / count)
    return {
        "mae": mae,
        "rmse": rmse,
        "r2": 1.0 - squared / total if total > 0 else None,
        "count": count,
        "nmae": mae / spread,
        "nrmse": rmse / spread,
        "std_true": math.sqrt(total / count),
        "std_pred": math.sqrt(sum((p - mean_pred) ** 2 for p in predicted) / count),
    }


def evaluation(
    truth: list[list[float | None]],
    predicted: list[list[float]],
    targets: list[str],
    spreads: list[float] | None = None,
) -> dict[str, Any]:
    """Regression metrics per target and over the targets.

    Args:
        truth: Real values per image (None where the image has no value of a target).
        predicted: Predictions per image, one per target.
        targets: The target names, in output order.
        spreads: Standard deviation of each target in the training part (:func:`target_stats`); 1 each
            when not given.

    Returns:
        ``mae``, ``rmse`` and ``r2`` (the mean over the targets that have values, in their units; R² only
        over the targets whose real values vary, 0 when none does),
        ``mae_norm`` and ``rmse_norm`` (the mean of each target's error divided by its spread: every target
        weighs alike, whatever its unit), ``per_target``
        (``{target: {mae, rmse, r2, count, nmae, nrmse, std_true, std_pred}}``) and ``points``
        (see :func:`sample_points`).
    """
    overall, per_target = overall_scores(truth, predicted, targets, spreads)
    return {**overall, "per_target": per_target, "points": sample_points(truth, predicted, targets)}


def overall_scores(
    truth: Sequence[Sequence[float | None]],
    predicted: Sequence[Sequence[float]],
    targets: list[str],
    spreads: list[float] | None = None,
) -> tuple[dict[str, float | None], dict[str, dict[str, float | None]]]:
    """The means over the targets and the metrics of each target (see :func:`evaluation`).

    Args:
        truth: Real values per image (None where the image has no value of a target).
        predicted: Predictions per image, one per target.
        targets: The target names, in output order.
        spreads: Standard deviation of each target in the training part; 1 each when not given.

    Returns:
        ``({mae, rmse, r2, mae_norm, rmse_norm}, {target: metrics})``; a target whose real values do not
        vary has no R² and stays out of the mean ``r2`` (#4316); when no target has one, ``r2`` is None
        (an undefined R² is not 0, #4526).
    """
    spread = spreads or [1.0] * len(targets)
    per_target: dict[str, dict[str, float | None]] = {}
    for k, name in enumerate(targets):
        pairs = [(row[k], pred[k]) for row, pred in zip(truth, predicted, strict=True)]
        known = [(float(t), float(p)) for t, p in pairs if t is not None]
        per_target[name] = _one_target([t for t, _ in known], [p for _, p in known], spread[k] or 1.0)
    scored = [m for m in per_target.values() if m["count"]]
    keys = {"mae": "mae", "rmse": "rmse", "r2": "r2", "mae_norm": "nmae", "rmse_norm": "nrmse"}
    overall = {key: _mean([m[source] for m in scored]) for key, source in keys.items()}
    return {
        key: (0.0 if value is None and key != "r2" else value) for key, value in overall.items()
    }, per_target


def _mean(values: list[Any]) -> float | None:
    """The mean of the values that are defined.

    Args:
        values: The value of each target (None where it is not defined: the R² of a target without variation).

    Returns:
        The mean, or None when no value is defined (an undefined R² stays undefined, #4526).
    """
    known = [float(v) for v in values if v is not None]
    return sum(known) / len(known) if known else None


def selection_value(
    truth: Sequence[Sequence[float | None]],
    predicted: Sequence[Sequence[float]],
    targets: list[str],
    spreads: list[float] | None,
    key: str,
) -> float | None:
    """One value of :func:`overall_scores` (the selection key, for the interval of the test metric, #964).

    Args:
        truth: Real values per image.
        predicted: Predictions per image.
        targets: The target names.
        spreads: Standard deviation of each target in the training part.
        key: ``mae``, ``rmse``, ``r2``, ``mae_norm`` or ``rmse_norm``.

    Returns:
        The value; None for an undefined ``r2``.
    """
    return overall_scores(truth, predicted, targets, spreads)[0][key]


def add_test_ci(
    out: Path,
    test: dict[str, Any],
    truth: list[list[float | None]],
    predicted: list[list[float]],
    spreads: list[float],
    key: str,
) -> None:
    """Keep the values and predictions of each test image and add the interval of the selection value (#964).

    Args:
        out: the output folder of the training.
        test: the test scores (``targets`` names the targets); ``ci`` is added when there is one.
        truth: real values of each test image.
        predicted: predictions of each test image.
        spreads: standard deviation of each target in the training part.
        key: the selection value (see :func:`selection_key`).
    """
    metric_ci.write_stats(out, {"task": "regression", "truth": truth, "predicted": predicted})
    score = partial(selection_value, targets=test["targets"], spreads=spreads, key=key)
    ci = metric_ci.regression_ci(truth, predicted, key, score)
    if ci:
        test["ci"] = ci


def part_intervals(
    truth: list[list[float | None]],
    predicted: list[list[float]],
    targets: list[str],
    spreads: list[float],
) -> dict[str, dict[str, Any]]:
    """The interval of each mean over the targets of a part (the validation part, #4235).

    Args:
        truth: real values of each image.
        predicted: predictions of each image.
        targets: the target names.
        spreads: standard deviation of each target in the training part.

    Returns:
        ``{metric: interval}`` for ``mae``, ``rmse``, ``r2`` and, with two targets or more, ``mae_norm`` and
        ``rmse_norm`` (see ``metric_ci.bootstrap``), without the ones that have no interval.
    """
    keys = ["mae", "rmse", "r2"] + (["mae_norm", "rmse_norm"] if len(targets) > 1 else [])
    found = {}
    for key in keys:
        score = partial(selection_value, targets=targets, spreads=spreads, key=key)
        ci = metric_ci.regression_ci(truth, predicted, key, score)
        if ci:
            found[key] = ci
    return found


def selection_key(metric: str, targets: list[str]) -> str:
    """The value of the results that picks the best epoch, stops early and ranks a grid (#885).

    With more than one target the mean RMSE or MAE in real units lets a target of large scale (a mass in
    grams) hide a small one (an age in years); the normalized mean (``rmse_norm``, ``mae_norm``) weighs them
    alike, as the training loss does. With one target, and for R² (already without unit), the metric itself.

    Args:
        metric: The selection metric of the run (``rmse``, ``mae`` or ``r2``).
        targets: The target names.

    Returns:
        ``<metric>_norm`` for RMSE and MAE with two targets or more, else ``metric``.
    """
    return f"{metric}_norm" if metric in ("mae", "rmse") and len(targets) > 1 else metric


def sample_points(
    truth: list[list[float | None]], predicted: list[list[float]], targets: list[str], limit: int = MAX_POINTS
) -> dict[str, list[list[float]]]:
    """``[actual, predicted]`` pairs of each target for the charts, at most ``limit`` in all.

    Args:
        truth: Real values per image (None where there is none).
        predicted: Predictions per image.
        targets: The target names.
        limit: The most pairs kept over every target (evenly spaced when there are more).

    Returns:
        ``{target: [[actual, predicted], ...]}``, rounded to 6 significant digits.
    """
    per = max(1, limit // max(1, len(targets)))
    out: dict[str, list[list[float]]] = {}
    for k, name in enumerate(targets):
        pairs = [
            [float(f"{float(actual):.6g}"), float(f"{float(pred[k]):.6g}")]
            for row, pred in zip(truth, predicted, strict=True)
            if (actual := row[k]) is not None
        ]
        step = max(1, math.ceil(len(pairs) / per))
        out[name] = pairs[::step][:per]
    return out
