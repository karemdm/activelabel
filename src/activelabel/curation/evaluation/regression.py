"""The numbers of a regression evaluation (#960): the error of each image and target, and the worst images.

FiftyOne has no evaluation of numbers, so :mod:`activelabel.curation.evaluation.fiftyone` computes it with
these functions and writes the errors next to the ground truth. The error of an image is the mean, over the
targets it has, of the absolute error divided by the target's standard deviation in the training part of the
model (:func:`training_spreads`, the one its training normalized by, #2598): a target in grams does not hide
one in years, and the normalized MAE is the training's. A target without it falls back to its standard
deviation in the evaluated images (1 when it does not vary there).
"""

from __future__ import annotations

import math
from typing import Any

from activelabel.labels.model import Label

Values = dict[str, float]


def predicted_values(labels: list[Label]) -> Values:
    """The value a model predicted for each target of one image.

    Args:
        labels: The labels the model predicted for the image (one per target, with ``value``).

    Returns:
        ``{target: value}`` (labels without a finite value are left out).
    """
    return {lb.label: float(lb.value) for lb in labels if lb.value is not None and math.isfinite(lb.value)}


def spreads(truth: dict[str, Values]) -> Values:
    """The standard deviation of each target among the evaluated images (1 when it does not vary).

    Args:
        truth: Image id to its real values.

    Returns:
        ``{target: spread}``.
    """
    found: dict[str, list[float]] = {}
    for values in truth.values():
        for target, value in values.items():
            found.setdefault(target, []).append(value)
    out: Values = {}
    for target, numbers in found.items():
        mean = sum(numbers) / len(numbers)
        std = math.sqrt(sum((v - mean) ** 2 for v in numbers) / len(numbers))
        out[target] = std if std > 0 else 1.0
    return out


def training_spreads(results: dict[str, Any]) -> Values:
    """The standard deviation of each target in the training part of a model, from its ``results.json``.

    ``target_std`` holds it (#2598); results written before it give it back as MAE / normalized MAE of a part.

    Args:
        results: The model's ``results.json``.

    Returns:
        ``{target: spread}`` of the targets it can tell (none for results without them).
    """
    given = results.get("target_std")
    if isinstance(given, dict):
        return {str(t): float(v) for t, v in given.items() if _positive(v)}
    out: Values = {}
    for part in ("val", "test"):
        for target, row in ((results.get(part) or {}).get("per_target") or {}).items():
            mae, nmae = row.get("mae"), row.get("nmae")
            if target not in out and _positive(mae) and _positive(nmae):
                out[target] = float(mae) / float(nmae)
    return out


def _positive(value: Any) -> bool:
    """Whether a value read from a JSON file is a finite number above 0.

    Args:
        value: The value.

    Returns:
        True for such a number.
    """
    return (
        isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value) and value > 0
    )


def image_errors(real: Values, predicted: Values) -> Values:
    """The absolute error of each target of one image that has both a real and a predicted value.

    Args:
        real: The real values of the image.
        predicted: The predicted values of the image.

    Returns:
        ``{target: |predicted - real|}``.
    """
    return {t: abs(predicted[t] - value) for t, value in real.items() if t in predicted}


def image_score(errors: Values, spread: Values) -> float | None:
    """The error of one image: the mean of its targets' absolute errors divided by their spread.

    Args:
        errors: The absolute error of each target (:func:`image_errors`).
        spread: The spread of each target (:func:`spreads`).

    Returns:
        The score rounded to 6 places, or None when the image has no target with both values.
    """
    if not errors:
        return None
    return round(sum(e / spread.get(t, 1.0) for t, e in errors.items()) / len(errors), 6)


def target_row(target: str, pairs: list[tuple[float, float]], spread: float) -> dict[str, Any]:
    """MAE, RMSE and R² of one target, and its MAE and RMSE divided by its spread.

    R² is None when the real values do not vary: it is not defined then (#4346).

    Args:
        target: Name of the target.
        pairs: ``(real, predicted)`` of every image that has both.
        spread: The spread of the target (:func:`spreads`).

    Returns:
        ``{"target", "mae", "rmse", "r2", "mae_norm", "rmse_norm", "images"}``.
    """
    count = len(pairs)
    mean = sum(r for r, _ in pairs) / count
    mae = sum(abs(p - r) for r, p in pairs) / count
    squared = sum((p - r) ** 2 for r, p in pairs)
    total = sum((r - mean) ** 2 for r, _ in pairs)
    rmse = math.sqrt(squared / count)
    return {
        "target": target,
        "mae": round(mae, 6),
        "rmse": round(rmse, 6),
        "r2": round(1.0 - squared / total, 6) if total > 0 else None,
        "mae_norm": round(mae / spread, 6),
        "rmse_norm": round(rmse / spread, 6),
        "images": count,
    }


def target_rows(
    truth: dict[str, Values], predicted: dict[str, Values], spread: Values
) -> list[dict[str, Any]]:
    """The metrics of each target with at least one image that has both values, in the order first seen.

    Args:
        truth: Image id to its real values.
        predicted: Image id to its predicted values.
        spread: The spread of each target (:func:`spreads`).

    Returns:
        One :func:`target_row` per target.
    """
    pairs: dict[str, list[tuple[float, float]]] = {}
    for image_id, real in truth.items():
        guess = predicted.get(image_id, {})
        for target, value in real.items():
            if target in guess:
                pairs.setdefault(target, []).append((value, guess[target]))
    return [target_row(t, found, spread.get(t, 1.0)) for t, found in pairs.items()]


def overall(rows: list[dict[str, Any]]) -> dict[str, float | None]:
    """The main numbers: the mean over the targets of the normalized RMSE and MAE and of R².

    The normalized RMSE is the number a training of several targets is chosen by (#2598): the model and its
    evaluation show the same metric.

    Args:
        rows: The metrics of each target (:func:`target_rows`).

    Returns:
        ``{"rmse_norm", "mae_norm", "r2"}`` (R² only over the targets whose real values vary, None when none
        does); with a single target also its ``mae`` and ``rmse`` (in its unit).
        None when no target could be measured.
    """
    if not rows:
        return {"rmse_norm": None, "mae_norm": None, "r2": None}
    r2 = [r["r2"] for r in rows if r["r2"] is not None]
    out: dict[str, float | None] = {
        "rmse_norm": round(sum(r["rmse_norm"] for r in rows) / len(rows), 6),
        "mae_norm": round(sum(r["mae_norm"] for r in rows) / len(rows), 6),
        "r2": round(sum(r2) / len(r2), 6) if r2 else None,
    }
    if len(rows) == 1:
        out.update(mae=rows[0]["mae"], rmse=rows[0]["rmse"])
    return out


def worst(scores: dict[str, float | None], limit: int) -> list[str]:
    """The images with the largest error, the worst first (an image without error is left out).

    Args:
        scores: Image id to its error (:func:`image_score`).
        limit: How many to list at most.

    Returns:
        Image ids.
    """
    scored = [(score, image_id) for image_id, score in scores.items() if score]
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [image_id for _, image_id in scored[:limit]]
