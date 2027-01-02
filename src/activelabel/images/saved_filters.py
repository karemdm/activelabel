"""Saved filters of Images: the filters of the gallery kept under a name, to come back to them.

Ported from the Continuous Learning (``data/media/saved_views.py``). A saved filter keeps what the gallery
is filtered by (the status, the classes, the tags, the size, the objects per image and the file name search)
as the page gives it; the server never reads it to filter. Names are per project, up to ``NAME_MAX``
characters and unique without regard to case. They are stored in ``<project>/views.json``::

    {"next": 3, "views": [{"id": "v001", "name": "<name>", "filter": {...}}, ...]}

in the order they were saved; an id is never given twice. A saved filter only helps to find images:
nothing that trains, measures or counts reads it.
"""

from __future__ import annotations

import threading
import unicodedata
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.core.storage import read_json_object, write_json

VIEWS_FILE = "views.json"
NAME_MAX = 60
_lock = threading.RLock()


def view_name(text: str) -> str:
    """Clean a name typed by a person: in NFC, spaces at the ends removed, runs of spaces made one.

    Args:
        text: what was typed.

    Returns:
        The name.

    Raises:
        CodedError: ``view_name_empty`` when nothing is left, ``view_name_too_long`` past ``NAME_MAX``.
    """
    name = " ".join(unicodedata.normalize("NFC", text).split())
    if not name:
        raise CodedError("view_name_empty", "Type a name for the saved filter.")
    if len(name) > NAME_MAX:
        raise CodedError(
            "view_name_too_long",
            f"The name has more than {NAME_MAX} characters.",
            length=len(name),
            max=NAME_MAX,
        )
    return name


def _load(project_dir: Path) -> tuple[int, list[dict[str, Any]]]:
    """Read the file of the saved filters.

    Args:
        project_dir: the project folder.

    Returns:
        The number of the next id and the saved filters (none when the file is missing or holds
        something else).
    """
    data = read_json_object(project_dir / VIEWS_FILE)
    views = data.get("views")
    items = [
        {"id": str(v["id"]), "name": str(v["name"]), "filter": dict(v["filter"])}
        for v in (views if isinstance(views, list) else [])
        if isinstance(v, dict) and {"id", "name"} <= v.keys() and isinstance(v.get("filter"), dict)
    ]
    next_id = data.get("next")
    return (next_id if isinstance(next_id, int) and next_id > 0 else len(items) + 1), items


def _save(project_dir: Path, next_id: int, views: list[dict[str, Any]]) -> None:
    """Write the file of the saved filters (kept with none, so an id is never given twice).

    Args:
        project_dir: the project folder.
        next_id: the number of the next id.
        views: the saved filters.
    """
    write_json(project_dir / VIEWS_FILE, {"next": next_id, "views": views})


def _check_free(views: list[dict[str, Any]], name: str, keep: str | None) -> None:
    """Refuse a name another saved filter has, in any case.

    Args:
        views: the saved filters.
        name: the clean name.
        keep: the id of the one being renamed (its own name is free for it), or None.

    Raises:
        ConflictError: ``view_name_taken``.
    """
    if any(v["name"].casefold() == name.casefold() and v["id"] != keep for v in views):
        raise ConflictError("view_name_taken", f'A saved filter is already named "{name}".', name=name)


def _find(views: list[dict[str, Any]], view_id: str) -> dict[str, Any]:
    """Find a saved filter by id.

    Args:
        views: the saved filters.
        view_id: the id.

    Returns:
        The saved filter.

    Raises:
        NotFoundError: ``view_not_found``.
    """
    for view in views:
        if view["id"] == view_id:
            return view
    raise NotFoundError("view_not_found", "This saved filter no longer exists.")


def list_views(project_dir: Path) -> list[dict[str, Any]]:
    """The saved filters of a project.

    Args:
        project_dir: the project folder.

    Returns:
        ``{id, name, filter}`` each, in the order they were saved.
    """
    return _load(project_dir)[1]


def add_view(project_dir: Path, text: str, filter_: dict[str, Any]) -> dict[str, Any]:
    """Save the filters under a name.

    Args:
        project_dir: the project folder.
        text: the name as typed.
        filter_: what the gallery is filtered by.

    Returns:
        The saved filter.

    Raises:
        CodedError: an empty, long or taken name (``ConflictError``).
    """
    name = view_name(text)
    with _lock:
        next_id, views = _load(project_dir)
        _check_free(views, name, None)
        view = {"id": f"v{next_id:03d}", "name": name, "filter": dict(filter_)}
        _save(project_dir, next_id + 1, [*views, view])
        return view


def rename_view(
    project_dir: Path, view_id: str, text: str | None, filter_: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Rename a saved filter (a change of case alone is a rename too), or give it new filters.

    The gallery gives new filters when the values that no longer exist left the saved filter (#4586).

    Args:
        project_dir: the project folder.
        view_id: the saved filter.
        text: the new name as typed; None keeps the name.
        filter_: the new filters; None keeps them.

    Returns:
        The saved filter changed.

    Raises:
        CodedError: an unknown id (``NotFoundError``), or an empty, long or taken name.
    """
    name = None if text is None else view_name(text)
    with _lock:
        next_id, views = _load(project_dir)
        view = _find(views, view_id)
        if name is not None:
            _check_free(views, name, view_id)
            view["name"] = name
        if filter_ is not None:
            view["filter"] = dict(filter_)
        _save(project_dir, next_id, views)
        return view


def remove_view(project_dir: Path, view_id: str) -> dict[str, Any]:
    """Delete a saved filter (the images and their tags are never touched).

    Args:
        project_dir: the project folder.
        view_id: the saved filter.

    Returns:
        The saved filter deleted.

    Raises:
        NotFoundError: ``view_not_found``.
    """
    with _lock:
        next_id, views = _load(project_dir)
        gone = _find(views, view_id)
        _save(project_dir, next_id, [v for v in views if v["id"] != view_id])
        return gone


def rename_tag_in_views(project_dir: Path, tag: str, to: str) -> int:
    """Follow a renamed tag in the saved filters that use it (#4532); the file is written only when one does.

    Args:
        project_dir: the project folder.
        tag: the old name.
        to: the new name (joined with it when a filter had both).

    Returns:
        How many saved filters changed.
    """
    if tag == to:
        return 0
    with _lock:
        next_id, views = _load(project_dir)
        changed = 0
        for view in views:
            tags = view["filter"].get("tags")
            if isinstance(tags, list) and tag in tags:
                view["filter"]["tags"] = list(dict.fromkeys(to if t == tag else t for t in tags))
                changed += 1
        if changed:
            _save(project_dir, next_id, views)
        return changed
