"""The facet counts of the image list, kept while nothing they are counted from changed (#3243).

With 20 thousand images, counting the facets goes over every image and takes 0.2 to 2 s. The gallery asks for
them at each change of filter, and the annotator and the review ask again for the size of their queue, often
with nothing changed. The counts of a query are kept under the stamp (modification time and size) of every
file at the top of the project folder and of its ``datasets`` folder: the labels, images, tags, tasks,
curation, map, rounds and versions all live there, so any write of one of them counts again. As with
:func:`~activelabel.core.storage.cached_read`, nothing is kept while a file changed in the last two seconds (a
second write in the same tick of the file clock, of the same size, would look unchanged). The counts are also
saved in the index of the image list (:mod:`activelabel.images.list_index`), so the first request after a
start of the server finds the counts of the same files there instead of reading every label (#3646). The
summary and the distributions of a project are kept the same way, under keys of their own (#3940).
"""

from __future__ import annotations

import json
import os
import threading
import time
from collections import OrderedDict
from collections.abc import Hashable
from pathlib import Path
from typing import Any

from activelabel.core.storage import RACY_NANOSECONDS
from activelabel.images import list_index

#: Queries kept, over every project (the last used).
MAX_KEPT = 32

#: Folders of a project whose files the counts may come from, besides its top folder.
WATCHED_FOLDERS = ("datasets",)

#: ``(name, mtime_ns, size)`` of every file watched, sorted.
Signature = tuple[tuple[str, int, int], ...]

_GUARD = threading.Lock()
_KEPT: OrderedDict[tuple[Path, Hashable], tuple[Signature, dict[str, Any]]] = OrderedDict()


def _listed(folder: Path, prefix: str) -> list[tuple[str, int, int]]:
    """The stamp of every file of one folder (not of its subfolders).

    Args:
        folder: The folder.
        prefix: Put before each name (tells the files of two folders apart).

    Returns:
        ``(prefix + name, mtime_ns, size)`` per file; empty for a folder that cannot be listed.
    """
    out = []
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                if entry.is_file():
                    stat = entry.stat()
                    out.append((prefix + entry.name, stat.st_mtime_ns, stat.st_size))
    except OSError:
        return []
    return out


def signature(project_dir: Path) -> Signature:
    """The stamp of every file the counts of a project may come from.

    Args:
        project_dir: Folder of the project.

    Returns:
        The stamps, sorted by name.
    """
    found = _listed(project_dir, "")
    for folder in WATCHED_FOLDERS:
        found += _listed(project_dir / folder, f"{folder}/")
    return tuple(sorted(found))


def _copy(counts: dict[str, Any]) -> dict[str, Any]:
    """A copy of the counts the caller may change (each group is a dict of its own).

    Args:
        counts: Group to its counts.

    Returns:
        The copy.
    """
    return {group: dict(values) if isinstance(values, dict) else values for group, values in counts.items()}


def lookup(project_dir: Path, key: Hashable) -> tuple[Signature, dict[str, Any] | None]:
    """The counts kept for a query, when no file changed since they were counted.

    Args:
        project_dir: Folder of the project.
        key: What tells the queries apart (every filter of the list, not the page or the order).

    Returns:
        The signature of the files now (give it to :func:`keep` with the new counts), and a copy of the kept
        counts, or None when there are none for these files.
    """
    now = signature(project_dir)
    with _GUARD:
        kept = _KEPT.get((project_dir, key))
        if kept is not None and kept[0] == now:
            _KEPT.move_to_end((project_dir, key))
            return now, _copy(kept[1])
    saved = list_index.saved_counts(project_dir, _text(key), _text(now))  # counted before a restart (#3646)
    if saved is not None:
        with _GUARD:
            _KEPT[(project_dir, key)] = (now, _copy(saved))
    return now, saved


def keep(project_dir: Path, key: Hashable, stamps: Signature, counts: dict[str, Any]) -> None:
    """Keep the counts of a query, unless a file changed in the last two seconds.

    Args:
        project_dir: Folder of the project.
        key: The key of the query (see :func:`lookup`).
        stamps: The signature :func:`lookup` gave before the counts were made: a write meanwhile changes the
            signature, and the next request counts again.
        counts: The counts (a copy is kept).
    """
    if stamps and time.time_ns() - max(stamp[1] for stamp in stamps) < RACY_NANOSECONDS:
        return
    with _GUARD:
        _KEPT[(project_dir, key)] = (stamps, _copy(counts))
        _KEPT.move_to_end((project_dir, key))
        while len(_KEPT) > MAX_KEPT:
            _KEPT.popitem(last=False)
    list_index.keep_counts(project_dir, _text(key), _text(stamps), counts)


def _text(value: Hashable) -> str:
    """A query key or a signature as the index saves it.

    Args:
        value: A tuple of plain values (texts, numbers, booleans, None, tuples).

    Returns:
        Its JSON text.
    """
    return json.dumps(value, ensure_ascii=False, default=str)
