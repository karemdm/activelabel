"""One page of the task list: the tasks a search and a filter keep, in the order asked for (#1701).

A project can hold hundreds of tasks and thousands of jobs; the screens read one page of tasks at a time,
without their jobs, and the jobs of one task when it is opened.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

PAGE_MAX = 200  # tasks (or jobs) one request may ask for
SORTS = ("created", "name", "images", "jobs", "progress", "edited")
STATES = ("todo", "partial", "done")


def folded(text: str) -> str:
    """A text without case and accents, to compare a search with a name.

    Args:
        text: The text.

    Returns:
        The text in lower case, without its accents.
    """
    decomposed = unicodedata.normalize("NFKD", text.casefold())
    return "".join(c for c in decomposed if not unicodedata.combining(c))


def matches(view: dict[str, Any], query: str) -> bool:
    """Whether a task answers a search: part of its name, or its id (``12`` or ``#12``).

    Args:
        view: The task as :func:`activelabel.web.core.task_view.task_view` gives it.
        query: The search typed (empty keeps every task).

    Returns:
        True when the task is kept.
    """
    wanted = folded(query.strip())
    if not wanted:
        return True
    return wanted in folded(str(view["name"])) or wanted.lstrip("#") == str(view["id"])


def progress_state(view: dict[str, Any]) -> str:
    """How far the annotation of a task (or a job) went.

    Args:
        view: The task or job, with its ``active`` and ``annotated`` counts.

    Returns:
        ``done`` (every active image annotated), ``partial`` (some) or ``todo`` (none, or no active image).
    """
    active, annotated = int(view["active"]), int(view["annotated"])
    if active and annotated >= active:
        return "done"
    return "partial" if annotated else "todo"


def natural(text: str) -> tuple[tuple[int, int | str], ...]:
    """A key that sorts names as people read them: "Task 2" before "Task 10", any case or accent.

    Args:
        text: The name.

    Returns:
        The parts of the folded name, numbers as numbers (each tagged so numbers and words compare).
    """
    parts = re.split(r"(\d+)", folded(text))
    return tuple((0, int(part)) if part.isdigit() else (1, part) for part in parts if part)


def _sort_value(view: dict[str, Any], key: str) -> Any:
    """The value a task is sorted by.

    Args:
        view: The task.
        key: One of :data:`SORTS`.

    Returns:
        A value that compares with the same key of the other tasks.
    """
    if key == "name":
        return natural(str(view["name"]))
    if key == "images":
        return int(view["active"])
    if key == "jobs":
        return int(view["job_count"])
    if key == "progress":
        return view["annotated"] / view["active"] if view["active"] else 0.0
    if key == "edited":
        return str((view.get("last_session") or {}).get("at") or "")
    return int(view["id"])  # created: ids grow with time


def task_page(
    views: list[dict[str, Any]],
    *,
    query: str = "",
    state: str = "",
    sort: str = "",
    desc: bool = False,
    offset: int = 0,
    limit: int | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """The tasks a search and a filter keep, sorted, and the page of them asked for.

    Args:
        views: Every task of the project, in creation order.
        query: Part of the name, or the id, of the tasks wanted.
        state: ``todo``, ``partial`` or ``done`` keeps only those tasks (see :func:`progress_state`); empty
            keeps all.
        sort: One of :data:`SORTS` (empty: creation order). Equal values keep the creation order.
        desc: Largest (or latest) first.
        offset: Tasks of the sorted list skipped.
        limit: Tasks given at most (None: all of them).

    Returns:
        ``(the page, how many tasks the search and the filter keep)``.

    Raises:
        ValueError: An unknown sort or state.
    """
    if sort and sort not in SORTS:
        raise ValueError(f"Unknown sort: {sort}. Use one of {', '.join(SORTS)}.")
    if state and state not in STATES:
        raise ValueError(f"Unknown state: {state}. Use one of {', '.join(STATES)}.")
    kept = [v for v in views if matches(v, query) and (not state or progress_state(v) == state)]
    if sort:
        kept.sort(key=lambda v: _sort_value(v, sort), reverse=desc)
    elif desc:
        kept.reverse()
    end = None if limit is None else offset + limit
    return kept[offset:end], len(kept)


def job_page(
    jobs: list[dict[str, Any]], *, query: str = "", state: str = "", offset: int = 0, limit: int | None = None
) -> tuple[list[dict[str, Any]], int]:
    """The jobs of a task a search (by number) and a filter keep, and the page of them asked for.

    Args:
        jobs: The jobs of the task, in order.
        query: Digits of the job number (``3`` keeps jobs 3, 13, 23...); empty keeps all.
        state: ``todo``, ``partial`` or ``done`` (see :func:`progress_state`); empty keeps all.
        offset: Jobs skipped.
        limit: Jobs given at most (None: all of them).

    Returns:
        ``(the page, how many jobs the search and the filter keep)``.

    Raises:
        ValueError: An unknown state.
    """
    if state and state not in STATES:
        raise ValueError(f"Unknown state: {state}. Use one of {', '.join(STATES)}.")
    wanted = query.strip().lstrip("#")
    kept = [j for j in jobs if wanted in str(j["n"]) and (not state or progress_state(j) == state)]
    end = None if limit is None else offset + limit
    return kept[offset:end], len(kept)


def without_jobs(view: dict[str, Any]) -> dict[str, Any]:
    """A task without the list of its jobs (``job_count`` still says how many it has).

    Args:
        view: The task.

    Returns:
        A copy without ``jobs``.
    """
    return {k: v for k, v in view.items() if k != "jobs"}


def id_list(text: str) -> list[int]:
    """The task ids of a comma-separated text, in order and without repeats.

    Args:
        text: For example ``3,7,12``.

    Returns:
        The ids.

    Raises:
        ValueError: A part is not a whole number.
    """
    out: list[int] = []
    for part in text.split(","):
        if not part.strip():
            continue
        try:
            number = int(part)
        except ValueError:
            raise ValueError(f"Not a task id: {part.strip()}.") from None
        if number not in out:
            out.append(number)
    return out
