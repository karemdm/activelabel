"""The list of projects a page at a time: search, type and order (the summaries come from a cache)."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from functools import partial
from typing import Any, Literal

from activelabel.web.core.state import AppState

#: The orders of the list. The first four are known from the project file; the last two need the counts.
Sort = Literal["updated", "created", "name", "images", "annotated"]

#: The most projects one call returns.
MAX_PAGE = 200

#: Classes a listed project still names (the project page has all of them); ``class_count`` has the total.
CLASSES_SHOWN = 20


def folded(text: str) -> str:
    """Text for comparing: lower case, without accents.

    Args:
        text: Any text.

    Returns:
        The text without accents, lower case and without the spaces around it.
    """
    plain = unicodedata.normalize("NFD", str(text or ""))
    return "".join(c for c in plain if not unicodedata.combining(c)).casefold().strip()


def _natural(text: str) -> list[Any]:
    """Key that sorts "Project 2" before "Project 10".

    Args:
        text: A name.

    Returns:
        The folded name cut into text and number parts.
    """
    return [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", folded(text))]


def matches(base: dict[str, Any], query: str, task: str) -> bool:
    """Whether a project passes the search text (words in name, description, type and "#id") and the type.

    Args:
        base: The project as ``project.json`` has it (or its stand-in when damaged).
        query: What was typed; every word must be found.
        task: The type of task wanted, empty for every type.

    Returns:
        True when the project is listed.
    """
    if task and base["task"] != task:
        return False
    text = folded(f"{base['name']} {base.get('description') or ''} {base['task']} #{base['id']}")
    return all(word in text for word in folded(query).split())


def ordered(
    bases: list[dict[str, Any]], sort: Sort, descending: bool, counts: Callable[[dict[str, Any]], int]
) -> list[dict[str, Any]]:
    """The projects in the chosen order (ties by id, in the same direction).

    Args:
        bases: The projects.
        sort: The order.
        descending: Largest, latest or last in the alphabet first.
        counts: Number a project has for ``images`` and ``annotated`` (read only for those orders).

    Returns:
        A new list.
    """
    keys: dict[str, Callable[[dict[str, Any]], Any]] = {
        "updated": lambda b: str(b.get("updated") or b.get("created") or ""),
        "created": lambda b: str(b.get("created") or ""),
        "name": lambda b: _natural(b["name"]),
        "images": counts,
        "annotated": counts,
    }
    # a stable sort keeps the id order among ties, in the direction asked
    by_id = sorted(bases, key=lambda b: b["id"], reverse=descending)
    return sorted(by_id, key=keys[sort], reverse=descending)


def trimmed(item: dict[str, Any]) -> dict[str, Any]:
    """The project without the long list of its classes: the first ones and how many there are.

    Args:
        item: A project overview.

    Returns:
        The overview with at most ``CLASSES_SHOWN`` classes, ``class_count`` and the colours of those classes.
    """
    classes = list(item.get("classes") or [])
    shown = classes[:CLASSES_SHOWN]
    colors = item.get("class_colors") or {}
    return {
        **item,
        "classes": shown,
        "class_count": len(classes),
        "class_colors": {name: colors[name] for name in shown if name in colors},
    }


def page_of(
    state: AppState,
    bases: list[dict[str, Any]],
    overview: Callable[[AppState, dict[str, Any]], dict[str, Any]],
    *,
    query: str,
    task: str,
    sort: Sort,
    descending: bool,
    offset: int,
    limit: int,
) -> dict[str, Any]:
    """One page of the list, with the totals the screen needs.

    Only the projects of the page are read, unless the order is by counts (then every project that passes the
    search is, from the summary kept until a file of the project changes).

    Args:
        state: The shared state of the application.
        bases: Every project as ``project.json`` has it (a damaged one as its stand-in).
        overview: Gives the overview of one of them.
        query: The search text.
        task: The type of task wanted, empty for every type.
        sort: The order.
        descending: The direction.
        offset: Projects left out before the page.
        limit: Projects in the page.

    Returns:
        ``{items, total, all, tasks}``: the page, the projects that pass the search and type, every
        project, and how many projects of each type pass the search (the type chips follow the search, not the
        type chosen, so a chip says what choosing it would show).
    """
    tasks: dict[str, int] = {}
    for base in bases:
        if matches(base, query, ""):
            tasks[base["task"]] = tasks.get(base["task"], 0) + 1
    found = [b for b in bases if matches(b, query, task)]
    read: dict[int, dict[str, Any]] = {}
    counts = partial(_count, state, overview, read, "active" if sort == "images" else "annotated")
    chosen = ordered(found, sort, descending, counts if sort in ("images", "annotated") else _none)
    items = [trimmed(read.get(b["id"]) or overview(state, b)) for b in chosen[offset : offset + limit]]
    return {"items": items, "total": len(found), "all": len(bases), "tasks": tasks}


def _none(_base: dict[str, Any]) -> int:
    """Count of an order that needs none.

    Args:
        _base: A project.

    Returns:
        Zero.
    """
    return 0


def _count(
    state: AppState,
    overview: Callable[[AppState, dict[str, Any]], dict[str, Any]],
    read: dict[int, dict[str, Any]],
    key: str,
    base: dict[str, Any],
) -> int:
    """A count of a project for the order, keeping the overview it was read from.

    Args:
        state: The shared state of the application.
        overview: Gives the overview of a project.
        read: Overviews read so far, by project id (this adds the project's).
        key: The count: ``active`` or ``annotated``.
        base: The project.

    Returns:
        The count.
    """
    read[base["id"]] = overview(state, base)
    return int(read[base["id"]]["counts"][key])
