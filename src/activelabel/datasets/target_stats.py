"""The values of the targets of a regression split, part by part (#961).

Per target: a histogram per part with the same bins, the outliers by Tukey's rule computed on the training
data, the shift of the mean of each other part in standard deviations of its training data, and the values
outside the range of that training data. With K-fold, the training data of a fold are the other folds, and
the training data of the test part are all the folds. With more than one target, the Pearson correlation of
each pair of targets.
"""

from __future__ import annotations

import math
from statistics import fmean, pstdev
from typing import Any

from activelabel.labels.model import Label

HIST_BINS = 10  # bars of a histogram at most (fewer with fewer distinct values)
TUKEY_K = 1.5  # Tukey's fences: this many interquartile ranges below Q1 and above Q3
MAX_OUTLIERS = 24  # outlier examples kept (the count has them all)
MIN_PAIRS = 3  # images with both targets needed for a correlation


def values_of(labels: dict[str, list[Label]]) -> dict[str, dict[str, float]]:
    """The value of each target of each image.

    Args:
        labels: image id -> its usable labels (one value per target).

    Returns:
        target -> image id -> value.
    """
    out: dict[str, dict[str, float]] = {}
    for image_id, items in labels.items():
        for lb in items:
            if lb.value is not None:
                out.setdefault(lb.label, {})[image_id] = float(lb.value)
    return out


def quantile(ordered: list[float], q: float) -> float:
    """A quantile with linear interpolation between the closest ranks.

    Args:
        ordered: the values, sorted, at least one.
        q: the quantile, from 0 to 1.

    Returns:
        The value at that quantile.
    """
    pos = (len(ordered) - 1) * q
    low = math.floor(pos)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (pos - low)


def bin_edges(values: list[float], count: int = HIST_BINS) -> list[float]:
    """The edges of bins of equal width over all the values, shared by the parts.

    Args:
        values: every value of the target.
        count: bins at most (fewer with fewer distinct values; one when they are all the same).

    Returns:
        ``bins + 1`` edges, from the smallest value to the largest.
    """
    low, high = min(values), max(values)
    bins = max(1, min(count, len(set(values))))
    if high == low:
        return [low, high]
    step = (high - low) / bins
    return [low + step * n for n in range(bins)] + [high]


def histogram(values: list[float], edges: list[float]) -> list[int]:
    """How many values fall in each bin (the last bin includes its upper edge).

    Args:
        values: the values of one part.
        edges: the edges of the bins (see :func:`bin_edges`).

    Returns:
        One count per bin.
    """
    counts = [0] * (len(edges) - 1)
    width = edges[-1] - edges[0]
    for v in values:
        n = 0 if width == 0 else int((v - edges[0]) / width * len(counts))
        counts[min(max(n, 0), len(counts) - 1)] += 1
    return counts


def significant(x: float | None) -> float | None:
    """A number with 4 significant digits for the JSON.

    Args:
        x: the number, or None.

    Returns:
        The rounded number, or None.
    """
    return None if x is None else float(f"{x:.4g}")


def _part(values: list[float], train: list[float], edges: list[float], is_train: bool) -> dict[str, Any]:
    """The figures of one part of one target.

    Args:
        values: the values of the part.
        train: the values of its training data.
        edges: the edges of the shared bins.
        is_train: the part is the training data itself (no shift, nothing outside).

    Returns:
        ``{count, mean, std, min, max, hist, shift, outside}``; ``shift`` is None without training data
        with spread, ``outside`` counts values below or above the training range.
    """
    sd = pstdev(train) if len(train) > 1 else 0.0
    shift = None
    if values and train and sd > 0 and not is_train:
        shift = (fmean(values) - fmean(train)) / sd
    outside = 0
    if train and not is_train:
        outside = sum(v < min(train) or v > max(train) for v in values)
    return {
        "count": len(values),
        "mean": significant(fmean(values)) if values else None,
        "std": significant(pstdev(values)) if len(values) > 1 else None,
        "min": significant(min(values)) if values else None,
        "max": significant(max(values)) if values else None,
        "hist": histogram(values, edges),
        "shift": significant(shift),
        "outside": outside,
    }


def _outliers(per_id: dict[str, float], train_ids: list[str], slot_of: dict[str, str]) -> dict[str, Any]:
    """The values outside Tukey's fences of the training data.

    Args:
        per_id: image id -> value of the target.
        train_ids: the images of the training data (the train part, or every fold).
        slot_of: image id -> its part (or ``fold<n>``).

    Returns:
        ``{low, high, count, examples: [{id, value, part}]}`` (fences None without training values).
    """
    ordered = sorted(per_id[i] for i in train_ids if i in per_id)
    if not ordered:
        return {"low": None, "high": None, "count": 0, "examples": []}
    q1, q3 = quantile(ordered, 0.25), quantile(ordered, 0.75)
    low, high = q1 - TUKEY_K * (q3 - q1), q3 + TUKEY_K * (q3 - q1)
    found = sorted((i for i, v in per_id.items() if v < low or v > high), key=lambda i: (per_id[i], i))
    examples = [{"id": i, "value": per_id[i], "part": slot_of.get(i)} for i in found[:MAX_OUTLIERS]]
    return {"low": significant(low), "high": significant(high), "count": len(found), "examples": examples}


def correlations(per_target: dict[str, dict[str, float]], order: list[str]) -> list[dict[str, Any]]:
    """The Pearson correlation of each pair of targets, over the images that have both.

    Args:
        per_target: target -> image id -> value.
        order: the targets, in order.

    Returns:
        ``[{a, b, r, n}]``; ``r`` is None with fewer than :data:`MIN_PAIRS` images or a constant target.
    """
    out = []
    for n, a in enumerate(order):
        for b in order[n + 1 :]:
            both = [i for i in per_target[a] if i in per_target[b]]
            xs, ys = [per_target[a][i] for i in both], [per_target[b][i] for i in both]
            r = None
            if len(both) >= MIN_PAIRS and pstdev(xs) > 0 and pstdev(ys) > 0:
                mx, my = fmean(xs), fmean(ys)
                cov = fmean([(x - mx) * (y - my) for x, y in zip(xs, ys, strict=True)])
                r = cov / (pstdev(xs) * pstdev(ys))
            out.append({"a": a, "b": b, "r": significant(r), "n": len(both)})
    return out


def target_stats(
    slots: dict[str, list[str]], labels: dict[str, list[Label]], targets: list[str]
) -> dict[str, Any]:
    """The statistics of the targets of a regression split.

    Args:
        slots: ``train``/``val``/``test``, or ``fold<n>`` and ``test`` with K-fold -> image ids.
        labels: image id -> its usable labels (one value per target).
        targets: the targets of the project, in order (others found come after them).

    Returns:
        ``{"targets": [{target, edges, parts: {slot: figures}, outliers}], "correlations": [...]}``.
    """
    per_target = values_of(labels)
    order = [t for t in targets if t in per_target] + [t for t in per_target if t not in targets]
    folds = [k for k in slots if k.startswith("fold")]
    train_of = {k: [i for f in folds if f != k for i in slots[f]] for k in folds}
    train_of["test"] = [i for f in folds for i in slots[f]] if folds else slots.get("train", [])
    train_of.update({k: slots["train"] for k in ("train", "val") if k in slots})
    slot_of = {i: k for k, ids in slots.items() for i in ids}
    all_train = train_of["test"]
    out = []
    for name in order:
        per_id = per_target[name]
        edges = bin_edges(list(per_id.values()))
        parts = {}
        for k, ids in slots.items():
            values = [per_id[i] for i in ids if i in per_id]
            train = [per_id[i] for i in train_of[k] if i in per_id]
            parts[k] = _part(values, train, edges, k == "train")
        out.append(
            {
                "target": name,
                "edges": [significant(e) for e in edges],
                "parts": parts,
                "outliers": _outliers(per_id, all_train, slot_of),
            }
        )
    return {"targets": out, "correlations": correlations(per_target, order)}


def target_warnings(report: dict[str, Any]) -> list[dict[str, Any]]:
    """A warning per part with values outside the range of its training data.

    Args:
        report: the result of :func:`target_stats`.

    Returns:
        ``target_out_of_range`` warnings with ``target``, ``count`` and ``part`` (or ``part: "fold", fold``).
    """
    out = []
    for item in report["targets"]:
        for k, figures in item["parts"].items():
            if not figures["outside"]:
                continue
            where = {"part": "fold", "fold": int(k[4:])} if k.startswith("fold") else {"part": k}
            out.append(
                {
                    "code": "target_out_of_range",
                    "target": item["target"],
                    "count": figures["outside"],
                    **where,
                }
            )
    return out
