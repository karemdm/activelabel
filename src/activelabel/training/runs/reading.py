"""How a metric of a part reads: its value, its 95 % interval and the images it was measured on (#4102).

Every metric is shown with its interval and its n, as the Continuous Learning does ("0.78 (0.61 to 0.90), 24
images"). The interval is the bootstrap one the worker recorded for the main test metric (#964); an accuracy
without it gets the Wilson interval of the share of images right, the interval of a proportion (ported from
``ml/measure/measure.py`` ``wilson_interval`` of the Continuous Learning). Below :data:`FLOOR` images the
reading is ``short``: the screens say "Not enough data (n 8)" first and keep the value and its interval beside
it, and a list sorted by the value puts the run after the others.
"""

from __future__ import annotations

import math
from typing import Any

#: Fewer images than this and a value changes a lot with one image more or less (the screens' ``FLOOR``).
FLOOR = 10
#: The z of a two-sided 95 % interval.
Z95 = 1.959963984540054
#: The metrics that are a share of the images measured, so a Wilson interval fits them.
SHARES = frozenset({"accuracy"})


def part_images(part: dict[str, Any] | None) -> int | None:
    """The images a part was measured on.

    Args:
        part: The results of a part (``val`` or ``test``).

    Returns:
        ``images`` when the worker wrote it, else the sum of the confusion matrix (one image per cell count),
        else ``None``.
    """
    if not isinstance(part, dict):
        return None
    images = part.get("images")
    if isinstance(images, int) and not isinstance(images, bool):
        return images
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
    ci = (part or {}).get("ci")
    low = high = kind = None
    if isinstance(ci, dict) and ci.get("metric") == metric and isinstance(ci.get("low"), int | float):
        low, high, kind = float(ci["low"]), float(ci["high"]), "bootstrap"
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
