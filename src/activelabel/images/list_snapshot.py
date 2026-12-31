"""Reading the index of the image list (:mod:`activelabel.images.list_index`) of one project (#3646).

A :class:`Snapshot` is an index that matches the JSON files now. What every request reads whole, the light
records and the label facts, is decoded once and kept in memory under the stamp of the file it comes from:
the light records while ``images.json`` does not change, the facts while ``annotations.json`` does not, and a
save of some images updates the kept facts of those images (:func:`labels_updated`) instead of decoding
50,000 rows again. The record and labels of the images of a page are read from the file for each page.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from activelabel.images import filters
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task

#: Seconds a reader waits for the lock of the database file.
BUSY_SECONDS = 10.0
#: Rows read per statement (below SQLite's limit of variables).
CHUNK = 900
#: Projects whose decoded rows are kept (the last used).
MAX_KEPT = 4
_EMPTY_LIST = "[]"

_GUARD = threading.Lock()
# index file -> (stamp of images.json, the light records)
_RECORDS: OrderedDict[Path, tuple[str, list[ImageRecord]]] = OrderedDict()
# index file -> (stamp of annotations.json, facts per image, images with a label that is not a pre-annotation)
_FACTS: OrderedDict[Path, tuple[str, dict[str, filters.Facts], frozenset[str]]] = OrderedDict()


class Closing:
    """A connection to an index file, closed at the end of a ``with`` block."""

    def __init__(self, path: Path) -> None:
        """Open the file.

        Args:
            path: The index file.
        """
        self.connection = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)

    def __enter__(self) -> sqlite3.Connection:
        """The open connection.

        Returns:
            The connection.
        """
        return self.connection

    def __exit__(self, *exc: object) -> None:
        """Close the connection.

        Args:
            *exc: The exception of the block, if any (not handled).
        """
        self.connection.close()


def decode_facts(text: str) -> filters.Facts:
    """Facts stored by the index (``[objects, reviewed, pending, classes, boxes]``).

    Args:
        text: The stored JSON list.

    Returns:
        The facts (tags and drawing not set).
    """
    objects, reviewed, pending, classes, boxes = json.loads(text)
    pairs = frozenset((c, s) for c, s in boxes)
    return filters.Facts(
        objects, frozenset(classes), frozenset(s for _, s in pairs), bool(reviewed), pending, boxes=pairs
    )


def _list(text: str) -> list[str]:
    """A JSON list of texts, without the parser for the empty one (most images have no issue nor alias).

    Args:
        text: The stored JSON list.

    Returns:
        The list.
    """
    return [] if text == _EMPTY_LIST else list(json.loads(text))


def _keep[T](kept: OrderedDict[Path, T], path: Path, value: T) -> None:
    """Keep a value of one index, dropping the least recently used project.

    Args:
        kept: The cache.
        path: The index file.
        value: What to keep.
    """
    kept[path] = value
    kept.move_to_end(path)
    while len(kept) > MAX_KEPT:
        kept.popitem(last=False)


def labels_updated(path: Path, before: str, after: str, changes: Mapping[str, tuple[str, bool]]) -> None:
    """Carry the kept facts of an index over a save that changed the rows of some images.

    Args:
        path: The index file.
        before: The stamp of ``annotations.json`` the rows matched before.
        after: Its stamp now.
        changes: Image id to its new facts (as stored) and whether it has a label that is not a
            pre-annotation.
    """
    with _GUARD:
        kept = _FACTS.get(path)
        if kept is None or kept[0] != before:
            _FACTS.pop(path, None)
            return
        facts, drawn = dict(kept[1]), set(kept[2])
        for image_id, (text, has_drawn) in changes.items():
            facts[image_id] = decode_facts(text)
            if has_drawn:
                drawn.add(image_id)
            else:
                drawn.discard(image_id)
        _keep(_FACTS, path, (after, facts, frozenset(drawn)))


def _window_conditions(status: str, classes: frozenset[str]) -> tuple[list[str], tuple[str, ...]]:
    """The SQL conditions of a window of the index and the values of their marks.

    Args:
        status: ``active``, ``excluded`` or ``all``.
        classes: The classes picked (any of them; none: no condition).

    Returns:
        The conditions (joined with ``AND``) and the values of their marks, in order.
    """
    conditions: list[str] = []
    args: tuple[str, ...] = ()
    if status != "all":
        conditions.append("status = ?")
        args = (status,)
    if classes:
        names = sorted(classes)
        marks = ",".join("?" * len(names))
        # the classes are the 4th item of the stored facts (see decode_facts)
        conditions.append(f"EXISTS (SELECT 1 FROM json_each(facts, '$[3]') WHERE value IN ({marks}))")
        args = (*args, *names)
    return conditions, args


@dataclass
class Snapshot:
    """An index that matches the JSON files of its project.

    Attributes:
        path: The index file.
        task: The task of the labels (None without labels).
        classes: The classes of the labels.
        images_stamp: The stamp of ``images.json`` it was made from.
        labels_stamp: The stamp of ``annotations.json`` it matches.
    """

    path: Path
    task: Task | None
    classes: list[str]
    images_stamp: str
    labels_stamp: str

    def light_records(self) -> list[ImageRecord]:
        """Every image with only the fields the filters and the order look at (no size, metrics, file).

        Returns:
            The records, in the order of ``images.json``; shared, do not change them; not for a page (see
            :meth:`page`).
        """
        with _GUARD:
            kept = _RECORDS.get(self.path)
        if kept is not None and kept[0] == self.images_stamp:
            return kept[1]
        with Closing(self.path) as connection:
            rows = connection.execute(
                "SELECT id, status, name, aliases, added, issues FROM images ORDER BY pos"
            ).fetchall()
        records = [
            ImageRecord(i, name, "", 0, 0, 0, added, status, issues=_list(iss), aliases=_list(al))
            for i, status, name, al, added, iss in rows
        ]
        with _GUARD:
            _keep(_RECORDS, self.path, (self.images_stamp, records))
        return records

    def _facts(self) -> tuple[dict[str, filters.Facts], frozenset[str]]:
        """The facts of every image and the images with a label that is not a pre-annotation.

        Returns:
            Both, kept while ``annotations.json`` keeps its stamp (shared: do not change them).
        """
        with _GUARD:
            kept = _FACTS.get(self.path)
        if kept is not None and kept[0] == self.labels_stamp:
            return kept[1], kept[2]
        with Closing(self.path) as connection:
            rows = connection.execute("SELECT id, facts, drawn FROM images").fetchall()
        decoded: dict[str, filters.Facts] = {}  # many images share the same facts: each text is decoded once
        facts = {i: decoded.get(text) or decoded.setdefault(text, decode_facts(text)) for i, text, _ in rows}
        drawn = frozenset(i for i, _, has_drawn in rows if has_drawn)
        with _GUARD:
            _keep(_FACTS, self.path, (self.labels_stamp, facts, drawn))
        return facts, drawn

    def facts(self, ids: Iterable[str]) -> dict[str, filters.Facts]:
        """The label facts of some images (tags and drawing not set, as :func:`filters.facts_for`).

        Args:
            ids: The images.

        Returns:
            Image id to its facts (empty facts for an image the index does not have).
        """
        every = self._facts()[0]
        empty = filters.Facts()
        return {i: every.get(i, empty) for i in ids}

    def drawn(self) -> frozenset[str]:
        """The images with a label that is not a pre-annotation.

        Returns:
            Their ids.
        """
        return self._facts()[1]

    def window(
        self, status: str, offset: int, limit: int, classes: frozenset[str] = frozenset()
    ) -> tuple[int, list[ImageRecord]]:
        """The images of one status and a slice of them, without reading every row.

        With classes, only the images that have one of them (as :func:`filters.keeps` with only classes
        picked): SQLite reads the classes of each row from its facts, so the facts of every image are not
        decoded in Python (#4044).

        Args:
            status: ``active``, ``excluded`` or ``all``.
            offset: Images to skip.
            limit: Images to give.
            classes: The classes picked (none: every image of the status).

        Returns:
            How many images are kept, and the light records of the slice (see :meth:`page`).
        """
        conditions, args = _window_conditions(status, classes)
        where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
        light = f"SELECT id, status, name, added FROM images {where} ORDER BY pos"  # noqa: S608
        with Closing(self.path) as connection:
            if classes:  # one pass over the facts: every kept row (a few fields), the slice taken here
                kept = connection.execute(light, args).fetchall()
                total, rows = len(kept), kept[offset : offset + limit]
            else:
                total = connection.execute(f"SELECT COUNT(*) FROM images {where}", args).fetchone()[0]  # noqa: S608
                rows = connection.execute(f"{light} LIMIT ? OFFSET ?", (*args, limit, offset)).fetchall()
        return total, [ImageRecord(i, name, "", 0, 0, 0, added, state) for i, state, name, added in rows]

    def page(self, ids: list[str]) -> tuple[list[ImageRecord], AnnotationSet | None]:
        """The full records and the labels of the images of a page.

        Args:
            ids: The images, in the order to show them.

        Returns:
            Their records in that order, and the labels of the page as a set (None without labels).
        """
        found: dict[str, tuple[str, str | None]] = {}
        with Closing(self.path) as connection:
            for start in range(0, len(ids), CHUNK):
                chunk = ids[start : start + CHUNK]
                marks = ",".join("?" * len(chunk))
                query = f"SELECT id, record, labels FROM images WHERE id IN ({marks})"  # noqa: S608
                found.update({i: (rec, lab) for i, rec, lab in connection.execute(query, chunk)})
        records = [ImageRecord(**json.loads(found[i][0])) for i in ids if i in found]
        if self.task is None:
            return records, None
        images = {
            i: [Label.from_dict(x) for x in json.loads(text)]
            for i, (_, text) in found.items()
            if text is not None
        }
        return records, AnnotationSet(self.task, list(self.classes), images, {})

    def names(self, ids: Iterable[str]) -> dict[str, str]:
        """The file names of some images.

        Args:
            ids: The images.

        Returns:
            Image id to its name, for the images of the project.
        """
        wanted = list(dict.fromkeys(ids))
        out: dict[str, str] = {}
        with Closing(self.path) as connection:
            for start in range(0, len(wanted), CHUNK):
                chunk = wanted[start : start + CHUNK]
                marks = ",".join("?" * len(chunk))
                query = f"SELECT id, name FROM images WHERE id IN ({marks})"  # noqa: S608
                out.update(dict(connection.execute(query, chunk).fetchall()))
        return out
