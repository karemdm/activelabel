"""The runs list a page at a time (#1775): filter, sort and page the runs, and sum up all of them.

A project can hold hundreds of runs. The Training step shows one page of them, filtered by words, status and
tags, and a summary of every run (counts, tags, the best result, the time spent training, the run to save
next), so it does not need the whole list.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.training.catalog.types import lower_is_better

#: How the status column sorts, the active runs first (as the table did).
STATUS_ORDER = {RUNNING: 0, QUEUED: 1, DONE: 2, FAILED: 3, CANCELLED: 4, "skipped": 5}
#: The columns the list sorts by.
SORT_KEYS = ("number", "name", "status", "model", "best", "duration", "note", "version", "created")
#: The status filter: one status, or ``active`` for the queued and running runs.
STATUS_FILTERS = ("active", QUEUED, RUNNING, DONE, FAILED, CANCELLED)
#: Most runs one page holds.
MAX_PAGE = 200
#: Fields of ``run.json`` only the details of a run show (``GET /runs/{n}``): the list leaves them out of an
#: ended run. A run still training keeps them (its setup shows while it starts).
DETAIL_FIELDS = ("packages", "device", "setup", "applied_params", "classes", "digest")


@dataclass(frozen=True)
class RunQuery:
    """Which runs a page shows and in what order.

    Attributes:
        text: Words that must all be in the number (``#12``), name, note or tags of a run.
        status: One of :data:`STATUS_FILTERS`, or empty for every status.
        tags: Tags a run must all have.
        sort: One of :data:`SORT_KEYS`.
        descending: Largest first.
        offset: Runs left out before the page.
        limit: Runs in the page; ``None`` for all of them.
    """

    text: str = ""
    status: str = ""
    tags: tuple[str, ...] = field(default_factory=tuple)
    sort: str = "number"
    descending: bool = True
    offset: int = 0
    limit: int | None = None


def is_active(run: dict[str, Any]) -> bool:
    """Whether a run is queued or running.

    Args:
        run: The run.

    Returns:
        True for a queued or running run.
    """
    return run.get("status") in UNFINISHED


def is_stopped(run: dict[str, Any]) -> bool:
    """Whether a run was canceled or failed, and was not paused to go on later (#4106).

    Args:
        run: The run.

    Returns:
        True for a failed run, or a canceled run without ``paused``.
    """
    return run.get("status") in (FAILED, CANCELLED) and not run.get("paused")


def slim(run: dict[str, Any]) -> dict[str, Any]:
    """A run as the list gives it: an ended run without :data:`DETAIL_FIELDS`.

    Args:
        run: The run.

    Returns:
        The run itself when it is queued or running, else a copy without the fields of its details.
    """
    return run if is_active(run) else {k: v for k, v in run.items() if k not in DETAIL_FIELDS}


def _time(text: Any) -> datetime | None:
    """A time of ``run.json``.

    Args:
        text: The ISO 8601 text.

    Returns:
        The time, or ``None`` when it is missing or unreadable.
    """
    try:
        return datetime.fromisoformat(str(text)) if text else None
    except ValueError:
        return None


def duration_ms(run: dict[str, Any], at: datetime | None = None) -> int | None:
    """How long a run trained, as the table shows it (the install of the environment does not count).

    A resumed run adds the time it trained before it stopped (``trained_before_ms``, set by the resume). A
    resume that stopped before it trained again (canceled in the queue, or its install failed) has no start
    of its own: it keeps what it trained before, once (#4525).

    Args:
        run: The run.
        at: The time an unfinished run counts to; ``None`` leaves an unfinished run without a duration.

    Returns:
        Milliseconds, or ``None`` when the run has not started training or has no end (a run queued again
        to resume has none until it starts).
    """
    start = _time(run.get("started"))
    end = _time(run.get("finished")) or at
    if run.get("phase") == "environment" or run.get("status") == QUEUED:
        return None
    if start is None and end is not None:
        return int(run.get("trained_before_ms") or 0) or None
    if start is None or end is None:
        return None
    if (start.tzinfo is None) != (end.tzinfo is None):
        return None
    return int(run.get("trained_before_ms") or 0) + max(0, round((end - start).total_seconds() * 1000))


def best_value(run: dict[str, Any]) -> float | None:
    """The best result of a run.

    Args:
        run: The run.

    Returns:
        The value, or ``None`` when the run has none.
    """
    best = run.get("best")
    value = best.get("value") if isinstance(best, dict) else None
    return float(value) if isinstance(value, int | float) and math.isfinite(value) else None


def _tags(run: dict[str, Any]) -> list[str]:
    """The tags of a run.

    Args:
        run: The run.

    Returns:
        Its tags (none when ``tags`` is not a list).
    """
    tags = run.get("tags")
    return [str(t) for t in tags] if isinstance(tags, list) else []


def matches(run: dict[str, Any], query: RunQuery) -> bool:
    """Whether a run passes the filter of a query.

    Args:
        run: The run.
        query: The query.

    Returns:
        True when the run has the status, every tag and every word asked for.
    """
    own = _tags(run)
    if not all(tag in own for tag in query.tags):
        return False
    if query.status == "active" and not is_active(run):
        return False
    if query.status and query.status != "active" and run.get("status") != query.status:
        return False
    hay = " ".join([f"#{run.get('number')}", str(run.get("name") or ""), str(run.get("note") or ""), *own])
    return all(word in hay.casefold() for word in query.text.casefold().split())


def _sort_value(run: dict[str, Any], key: str, at: datetime) -> Any:
    """The value a run sorts by.

    Args:
        run: The run.
        key: One of :data:`SORT_KEYS`.
        at: Now, for the duration of a run still training.

    Returns:
        The value, or ``None`` (sorted last in both directions) when the run has none.
    """
    if key == "status":
        return STATUS_ORDER.get(str(run.get("status")), 9)
    if key == "best":
        return best_value(run)
    if key == "duration":
        return duration_ms(run, at)
    if key in ("name", "note", "model"):
        return str(run.get(key) or "").casefold() or None
    if key == "version":
        return run.get("dataset") if isinstance(run.get("dataset"), int) else None
    if key == "created":
        return str(run.get("created") or "") or None
    return run.get("number")


def sort_runs(runs: list[dict[str, Any]], key: str, descending: bool, at: datetime) -> list[dict[str, Any]]:
    """The runs in the order of a column; runs without a value go last, equal values keep the newest first.

    By the best result, a run measured on too few images (``best.short``, #4102) goes after the others, before
    the runs without a value: its value is shown, but it does not rank.

    Args:
        runs: The runs, newest first.
        key: One of :data:`SORT_KEYS`.
        descending: Largest first.
        at: Now, for the duration of a run still training.

    Returns:
        A sorted copy.
    """
    valued = [(v, r) for r in runs if (v := _sort_value(r, key, at)) is not None]
    empty = [r for r in runs if _sort_value(r, key, at) is None]
    valued.sort(key=lambda pair: pair[0], reverse=descending)
    short = [r for _, r in valued if key == "best" and _short(r)]
    return [r for _, r in valued if not (key == "best" and _short(r))] + short + empty


def _short(run: dict[str, Any]) -> bool:
    """Whether the best result of a run was measured on too few images to rank (#4102).

    Args:
        run: The run.

    Returns:
        ``best.short`` of the run.
    """
    best = run.get("best")
    return isinstance(best, dict) and best.get("short") is True


def page_of(runs: list[dict[str, Any]], query: RunQuery, at: datetime) -> tuple[list[dict[str, Any]], int]:
    """The page of runs a query asks for.

    Args:
        runs: Every run, newest first.
        query: The query.
        at: Now, for the duration of a run still training.

    Returns:
        ``(page, matched)``: the runs of the page and how many runs pass the filter.
    """
    kept = sort_runs([r for r in runs if matches(r, query)], query.sort, query.descending, at)
    end = None if query.limit is None else query.offset + query.limit
    return kept[query.offset : end], len(kept)


def all_tags(runs: Iterable[dict[str, Any]]) -> list[str]:
    """The tags of the runs, each once, in alphabetical order.

    Args:
        runs: The runs.

    Returns:
        The tags.
    """
    return sorted({tag for r in runs for tag in _tags(r)}, key=lambda tag: (tag.casefold(), tag))


def best_run(runs: list[dict[str, Any]], metric_of: Callable[[dict[str, Any]], str]) -> dict[str, Any] | None:
    """The finished run with the best result, when every run has the same metric.

    It is the one rule of "the best run": the figure above the runs names it and the table stars its result
    (#1934). A failed, canceled or running run never counts, and an error metric (``mae``, ``rmse``) ranks
    the lowest value first.

    Args:
        runs: Every run.
        metric_of: The metric a run is selected by (empty when unknown).

    Returns:
        The run, or ``None`` when the runs have different metrics (their values do not rank) or no result.
    """
    metrics = {m for m in map(metric_of, runs) if m}
    if len(metrics) != 1:
        return None
    sign = -1.0 if lower_is_better(metrics.pop()) else 1.0
    scored = [r for r in runs if r.get("status") == DONE and best_value(r) is not None]
    return max(scored, key=lambda r: sign * (best_value(r) or 0.0), default=None)


def lead_run(runs: Iterable[dict[str, Any]], metric_of: Callable[[dict[str, Any]], str]) -> int | None:
    """The run whose "Save as model" is the screen's one primary action (#3051).

    It is the finished run not saved yet, still with its weights, with the best value of the metric it was
    selected by (an error metric ranks the lowest first); on a tie, the newest. A run whose metric is zero or
    missing did not learn and never leads, so a failed or empty run is not the one the screen offers to save.
    When those runs were selected by different metrics their values do not rank, and the newest leads.

    Args:
        runs: Every run, each with ``model_number`` and ``has_weights``.
        metric_of: The metric a run is selected by (empty when unknown).

    Returns:
        Its number, or ``None``.
    """
    ready = [
        r
        for r in runs
        if r.get("status") == DONE
        and not r.get("model_number")
        and r.get("has_weights") is not False
        and best_value(r)
    ]
    metrics = {metric_of(r) for r in ready}
    sign = (-1.0 if lower_is_better(next(iter(metrics))) else 1.0) if len(metrics) == 1 else 0.0
    lead = max(ready, key=lambda r: (sign * (best_value(r) or 0.0), int(r["number"])), default=None)
    return int(lead["number"]) if lead else None


def summary(runs: list[dict[str, Any]], metric_of: Callable[[dict[str, Any]], str]) -> dict[str, Any]:
    """What the Training step says of every run, whatever page it shows.

    Args:
        runs: Every run, each with ``model_number`` and ``has_weights``.
        metric_of: The metric a run is selected by (empty when unknown).

    Returns:
        ``{total, counts, stopped, active, tags, best, lead, time, time_done}``: how many runs there are
        and by status, how many were canceled or failed and not paused (a button under the list deletes them),
        the numbers of the queued and running ones, every tag, the best finished run (``None`` if the metrics
        differ), the run to save next, and ``{ms, timed}`` the time the ended runs trained and how many have a
        duration (the time of a run still training is added by the screen, which reads it live); ``time_done``
        is the same for the runs that finished well, for the average of a training (a canceled or failed run
        is not one).
    """
    counts: dict[str, int] = {}
    for r in runs:
        counts[str(r.get("status"))] = counts.get(str(r.get("status")), 0) + 1
    times = [ms for r in runs if not is_active(r) and (ms := duration_ms(r)) is not None and ms > 0]
    done = [ms for r in runs if r.get("status") == DONE and (ms := duration_ms(r)) is not None and ms > 0]
    return {
        "total": len(runs),
        "counts": counts,
        "stopped": sum(1 for r in runs if is_stopped(r)),
        "active": [int(r["number"]) for r in runs if is_active(r)],
        "tags": all_tags(runs),
        "best": best_run(runs, metric_of),
        "lead": lead_run(runs, metric_of),
        "time": {"ms": sum(times), "timed": len(times)},
        "time_done": {"ms": sum(done), "timed": len(done)},
    }
