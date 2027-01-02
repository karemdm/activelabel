"""Summary of a replicas run (#965): one configuration trained with several seeds.

The spread between seeds says how much of a difference between two trainings is luck. Each metric of the
validation and test results is summarized by its mean over the seeds, the sample standard deviation and the
95 % confidence interval of the mean (Student's t, two-sided). With K-fold, a seed's value is the mean over
its folds; a seed that lost a fold is left out (listed in ``incomplete``), so every value averages the same
folds (#4525).
"""

from __future__ import annotations

import math
import statistics
from typing import Any

#: two-sided 95 % quantiles of Student's t by degrees of freedom (1 to 30); beyond, the normal 1.96
T95 = (
    12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
    2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
    2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042,
)  # fmt: skip
#: the parts of a training's results that are summarized
SPLITS = ("val", "test")
#: numbers of the results that are counts, not metrics: the images of the test part (#3103)
COUNTS = frozenset({"images"})


def t95(df: int) -> float:
    """The two-sided 95 % quantile of Student's t.

    Args:
        df: degrees of freedom (at least 1).

    Returns:
        The quantile (1.96 beyond 30 degrees of freedom).
    """
    return T95[df - 1] if df <= len(T95) else 1.96


def mean_ci(values: list[float]) -> dict[str, Any]:
    """Mean, sample standard deviation and 95 % confidence interval of the mean.

    Args:
        values: one value per seed.

    Returns:
        ``{n, mean, sd, low, high, values}``; with fewer than two values ``sd``, ``low`` and ``high`` are
        ``None`` (and ``mean`` too without any).
    """
    n = len(values)
    out: dict[str, Any] = {"n": n, "mean": statistics.fmean(values) if n else None, "values": list(values)}
    if n < 2:
        return out | {"sd": None, "low": None, "high": None}
    sd = statistics.stdev(values)
    half = t95(n - 1) * sd / math.sqrt(n)
    return out | {"sd": sd, "low": out["mean"] - half, "high": out["mean"] + half}


def summarize(entries: list[dict[str, Any]], results: dict[str, dict[str, Any] | None]) -> dict[str, Any]:
    """Summarize the metrics of the replicas of a run.

    Args:
        entries: the ``children`` of ``run.json`` (``id``, ``values`` with the child's ``seed``).
        results: ``results.json`` of each finished child by id (``None`` for a failed one).

    Returns:
        ``{seeds, incomplete, val, test}``: ``seeds`` the seeds whose every training (every fold) finished,
        in the run's order, and ``incomplete`` those with some but not all; ``val`` and ``test`` map each
        metric every one of the ``seeds`` has to :func:`mean_ci` (``values`` in the order of ``seeds``). A
        part no training has is an empty mapping.
    """
    planned: dict[Any, int] = {}
    per_seed: dict[Any, list[dict[str, Any]]] = {}
    for entry in entries:
        seed = (entry.get("values") or {}).get("seed")
        planned[seed] = planned.get(seed, 0) + 1
        done = results.get(entry["id"])
        if done:
            per_seed.setdefault(seed, []).append(done)
    incomplete = [seed for seed, runs in per_seed.items() if len(runs) < planned[seed]]
    per_seed = {seed: runs for seed, runs in per_seed.items() if seed not in incomplete}
    out: dict[str, Any] = {"seeds": list(per_seed), "incomplete": incomplete}
    for split in SPLITS:
        means = [_fold_means([r.get(split) for r in runs]) for runs in per_seed.values()]
        shared = set.intersection(*(set(m) for m in means)) if means else set()
        out[split] = {k: mean_ci([m[k] for m in means]) for k in sorted(shared)}
    return out


def _fold_means(parts: list[Any]) -> dict[str, float]:
    """The mean over the folds of a seed of each metric every fold has.

    Args:
        parts: the ``val`` (or ``test``) results of the seed's folds.

    Returns:
        Metric -> mean; a metric that is not a finite number in each fold is left out, and so is a count
        (:data:`COUNTS`).
    """
    found = [
        {k: v for k, v in p.items() if k not in COUNTS and _number(v)} for p in parts if isinstance(p, dict)
    ]
    if not found or len(found) != len(parts):
        return {}
    shared = set.intersection(*(set(f) for f in found))
    return {k: statistics.fmean(float(f[k]) for f in found) for k in shared}


def _number(value: Any) -> bool:
    """Whether a result is a finite number (not a boolean, a list or a mapping).

    Args:
        value: a value of the results.

    Returns:
        True for a finite int or float.
    """
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
