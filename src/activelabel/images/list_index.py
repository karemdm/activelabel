"""The index of the image list of a project: a SQLite cache of ``images.json`` and ``annotations.json``.

See #3646.

With 50,000 images, the first page of the image list after a start of the server parsed both files whole
(30 MB of JSON, several seconds) before it could show 60 cards. The index keeps, per image, what the list
reads: the scope fields of the record (status, name, aliases, date, issues), the facts the label filters
look at (:class:`activelabel.images.filters.Facts`), and the record and labels as JSON text, read only for
the images of the page. It lives in ``<project>/index/list.sqlite`` (standard ``sqlite3``).

The JSON files stay the truth. The index is a cache that can always be thrown away: it holds the stamp
(modification time and size) of the two files it was made from, and :func:`open_fresh` answers it only while
both files still have that stamp. Every save of the labels of some images (:func:`labels_saved`) updates their
rows at once; any other write, or a change made outside the app, leaves the index stale until the worker
thread made it again from the files (:func:`schedule`). Deleting the folder only makes the next start
slower. As in the label index of the Continuous Learning, a missing or damaged index is never an error: the
list then reads the JSON files.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from collections.abc import Collection, Iterable
from pathlib import Path
from typing import Any

from activelabel.core.storage import RACY_NANOSECONDS, file_stamp
from activelabel.images import filters, list_snapshot
from activelabel.images import manifest as manifest_module
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels import model as labels_model
from activelabel.labels.model import AnnotationSet, Label, is_preannotation
from activelabel.labels.tasks import Task

LOGGER = logging.getLogger(__name__)

# held while rows are written, so the worker's rebuild and the update of a save never interleave
_WRITING = threading.Lock()

INDEX_DIR = "index"
INDEX_FILE = "list.sqlite"
#: Bumped when the rows change meaning: an index of another version is made again.
VERSION = "2"
#: Seconds a reader or writer waits for the lock of the database file.
BUSY_SECONDS = 10.0

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS images (pos INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,"
    " status TEXT NOT NULL, name TEXT NOT NULL, aliases TEXT NOT NULL, added TEXT NOT NULL,"
    " issues TEXT NOT NULL, record TEXT NOT NULL, labels TEXT, facts TEXT NOT NULL, drawn INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS counts (key TEXT PRIMARY KEY, signature TEXT NOT NULL, body TEXT NOT NULL)",
)
#: Covering indexes, made by :func:`rebuild` once the table is empty (never on the rows of an older index):
#: a read of every image (light records, ids, facts) then skips the record and labels of each row (#3940).
_COVERING = (
    "CREATE INDEX IF NOT EXISTS light ON images (pos, id, status, name, aliases, added, issues)",
    "CREATE INDEX IF NOT EXISTS facts ON images (id, facts, drawn)",
)
#: Facet counts kept in the index (the last written), so a start of the server does not count them again; the
#: summary and the distributions of the project are kept there too (#3940).
MAX_COUNTS = 64


def index_path(project_dir: Path) -> Path:
    """The file of the index of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``<project>/index/list.sqlite``.
    """
    return project_dir / INDEX_DIR / INDEX_FILE


def _stamp_text(stamp: tuple[int, int] | None) -> str:
    """A file stamp as stored in the index.

    Args:
        stamp: ``(mtime_ns, size)``, or None for a missing file.

    Returns:
        ``"<mtime_ns>:<size>"``, or ``"none"``.
    """
    return "none" if stamp is None else f"{stamp[0]}:{stamp[1]}"


def _connect(path: Path) -> sqlite3.Connection:
    """A connection to the index file, its tables made when missing.

    Args:
        path: The index file (its folder is made).

    Returns:
        The open connection (close it after use).
    """
    path.parent.mkdir(exist_ok=True)  # never the project folder: a deleted project stays deleted
    connection = sqlite3.connect(path, timeout=BUSY_SECONDS, check_same_thread=False)
    for statement in _SCHEMA:
        connection.execute(statement)
    return connection


def _encode_facts(found: filters.Facts) -> str:
    """The facts of an image as stored in the index.

    Args:
        found: The facts (tags and drawing are not stored: they live in files of their own).

    Returns:
        A JSON list ``[objects, reviewed, pending, classes, boxes]``.
    """
    return json.dumps(
        [found.objects, int(found.reviewed), found.pending, sorted(found.classes), sorted(found.boxes)],
        ensure_ascii=False,
    )


def _label_cells(labels: list[Label] | None, task: Task | None) -> tuple[str | None, str, int]:
    """The cells of a row that come from the labels of the image.

    Args:
        labels: Its labels (None: not in the annotations).
        task: The task of the project.

    Returns:
        The labels as JSON (None when not in the annotations), the facts, and 1 when a label is not a
        pre-annotation (what makes an image listed in ``in_progress.json`` count as in progress).
    """
    text = None if labels is None else json.dumps([lb.as_dict() for lb in labels], ensure_ascii=False)
    drawn = int(any(not is_preannotation(lb) for lb in labels or []))
    return text, _encode_facts(filters.facts_of(labels, task)), drawn


def _meta(connection: sqlite3.Connection) -> dict[str, str]:
    """Every value of the ``meta`` table.

    Args:
        connection: The open index.

    Returns:
        Key to value.
    """
    return dict(connection.execute("SELECT key, value FROM meta").fetchall())


def _set_meta(connection: sqlite3.Connection, values: dict[str, str]) -> None:
    """Write some values of the ``meta`` table.

    Args:
        connection: The open index (inside the caller's transaction).
        values: Key to value.
    """
    connection.executemany("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", list(values.items()))


def _settled(paths: Iterable[Path]) -> bool:
    """Whether no file changed in the last two seconds (a stamp taken earlier could name two contents).

    Args:
        paths: The files.

    Returns:
        True when every existing file is older than :data:`RACY_NANOSECONDS`.
    """
    now = time.time_ns()
    return all(stamp is None or now - stamp[0] >= RACY_NANOSECONDS for stamp in map(file_stamp, paths))


def rebuild(project_dir: Path) -> bool:
    """Make the index of a project again from its JSON files (one transaction: readers see old or new rows).

    Args:
        project_dir: Folder of the project.

    Returns:
        True when the index matches the files afterwards; False when a file changed meanwhile (or in the
        last two seconds) and the index was left stale.
    """
    manifest = Manifest(project_dir)
    labels_file = labels_model.annotations_path(project_dir)
    stamps = (file_stamp(manifest.path), file_stamp(labels_file))
    if stamps[0] is None or not _settled((manifest.path, labels_file)):
        return False
    records = manifest.items_readonly()
    annotations = labels_model.load_annotations_readonly(project_dir)
    rows = _rows(records, annotations)
    with _WRITING:  # a save of labels cannot update the rows between the last look at the files and the write
        if (file_stamp(manifest.path), file_stamp(labels_file)) != stamps:
            return False
        connection = _connect(index_path(project_dir))
        try:
            with connection:
                connection.execute("DELETE FROM images")
                for statement in _COVERING:
                    connection.execute(statement)
                connection.executemany("INSERT INTO images VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
                _set_meta(connection, _head(annotations, stamps))
        finally:
            connection.close()
    return True


def _rows(records: list[dict[str, Any]], annotations: AnnotationSet | None) -> list[tuple[Any, ...]]:
    """The rows of the index, one per image, in the order of ``images.json``.

    Args:
        records: The items of ``images.json`` as parsed (not changed).
        annotations: The labels of the project, or None.

    Returns:
        The rows of the ``images`` table.
    """
    labels_of = annotations.images if annotations else {}
    task = annotations.task if annotations else None
    rows = []
    for pos, item in enumerate(records):
        record = ImageRecord(**item)
        text, facts, drawn = _label_cells(labels_of.get(record.id), task)
        rows.append(
            (
                pos,
                record.id,
                record.status,
                record.name,
                json.dumps(record.aliases, ensure_ascii=False),
                record.added,
                json.dumps(record.issues, ensure_ascii=False),
                json.dumps(record.as_dict(), ensure_ascii=False),
                text,
                facts,
                drawn,
            )
        )
    return rows


def _head(annotations: AnnotationSet | None, stamps: tuple[tuple[int, int] | None, ...]) -> dict[str, str]:
    """The ``meta`` values of an index made from some files.

    Args:
        annotations: The labels of the project, or None.
        stamps: The stamps of ``images.json`` and ``annotations.json``.

    Returns:
        The values: version, both stamps, the task and classes of the labels (empty without labels).
    """
    return {
        "version": VERSION,
        "images": _stamp_text(stamps[0]),
        "labels": _stamp_text(stamps[1]),
        "task": annotations.task.value if annotations else "",
        "classes": json.dumps(annotations.classes if annotations else [], ensure_ascii=False),
    }


def labels_saved(
    project_dir: Path, before: tuple[int, int] | None, annotations: AnnotationSet, changed: Collection[str]
) -> None:
    """Bring the index up to date after a save of ``annotations.json`` (a hook of ``save_annotations``).

    When the index matched the file just before the save and the saver names the images it changed, only
    their rows are written again (saving one image of 50,000 stays cheap); otherwise the index is made again
    in the background.

    Args:
        project_dir: Folder of the project.
        before: The stamp of ``annotations.json`` before the save.
        annotations: The set just saved (only read).
        changed: The images whose labels may have changed; empty when the caller does not know them.
    """
    path = index_path(project_dir)
    if not path.is_file():
        schedule(project_dir)
        return
    try:
        if not changed or not _update_labels(path, project_dir, before, annotations, changed):
            schedule(project_dir)
    except sqlite3.Error as error:
        LOGGER.warning("Image list index of %s not updated: %s", project_dir, error)
        schedule(project_dir)


def _update_labels(
    path: Path,
    project_dir: Path,
    before: tuple[int, int] | None,
    annotations: AnnotationSet,
    changed: Collection[str],
) -> bool:
    """Write again the rows of the changed images, when the index matched the file before the save.

    Args:
        path: The index file.
        project_dir: Folder of the project.
        before: The stamp of ``annotations.json`` before the save.
        annotations: The set just saved.
        changed: The images whose labels may have changed.

    Returns:
        True when the rows were written and the index matches the file again.
    """
    with _WRITING:  # not while the worker writes rows made from the labels as they were before this save
        return _write_rows(path, project_dir, before, annotations, changed)


def _write_rows(
    path: Path,
    project_dir: Path,
    before: tuple[int, int] | None,
    annotations: AnnotationSet,
    changed: Collection[str],
) -> bool:
    """Write again the rows of the changed images (the body of :func:`_update_labels`, under its lock).

    Args:
        path: The index file.
        project_dir: Folder of the project.
        before: The stamp of ``annotations.json`` before the save.
        annotations: The set just saved.
        changed: The images whose labels may have changed.

    Returns:
        True when the rows were written and the index matches the file again.
    """
    after = file_stamp(labels_model.annotations_path(project_dir))
    connection = _connect(path)
    try:
        with connection:
            meta = _meta(connection)
            if meta.get("version") != VERSION or meta.get("labels") != _stamp_text(before):
                return False
            if meta.get("task") != annotations.task.value:
                return False
            updates = []
            for image_id in changed:
                text, facts, drawn = _label_cells(annotations.images.get(image_id), annotations.task)
                updates.append((text, facts, drawn, image_id))
            changes = {image_id: (facts, bool(drawn)) for _, facts, drawn, image_id in updates}
            connection.executemany("UPDATE images SET labels = ?, facts = ?, drawn = ? WHERE id = ?", updates)
            _set_meta(
                connection,
                {
                    "labels": _stamp_text(after),
                    "classes": json.dumps(annotations.classes, ensure_ascii=False),
                },
            )
    finally:
        connection.close()
    list_snapshot.labels_updated(path, _stamp_text(before), _stamp_text(after), changes)
    return True


def saved_counts(project_dir: Path, key: str, signature: str) -> dict[str, Any] | None:
    """The facet counts of a query saved in the index, when the files they were counted from did not change.

    Args:
        project_dir: Folder of the project.
        key: The query (:mod:`activelabel.web.core.facet_cache`), as text.
        signature: The stamps of the files of the project now, as text.

    Returns:
        The counts, or None.
    """
    path = index_path(project_dir)
    if not _ENABLED.is_set() or not path.is_file():
        return None
    try:
        with list_snapshot.Closing(path) as connection:
            row = connection.execute("SELECT signature, body FROM counts WHERE key = ?", (key,)).fetchone()
    except sqlite3.Error:
        return None
    if row is None or row[0] != signature:
        return None
    counts: dict[str, Any] = json.loads(row[1])
    return counts


def keep_counts(project_dir: Path, key: str, signature: str, counts: dict[str, Any]) -> None:
    """Save the facet counts of a query in the index (only once it exists: never the first write of it).

    Args:
        project_dir: Folder of the project.
        key: The query, as text.
        signature: The stamps of the files they were counted from, as text.
        counts: The counts.
    """
    path = index_path(project_dir)
    if not _ENABLED.is_set() or not path.is_file():
        return
    try:
        connection = _connect(path)
        try:
            with connection:
                connection.execute(
                    "INSERT OR REPLACE INTO counts (key, signature, body) VALUES (?, ?, ?)",
                    (key, signature, json.dumps(counts, ensure_ascii=False)),
                )
                connection.execute(
                    "DELETE FROM counts WHERE rowid NOT IN"
                    " (SELECT rowid FROM counts ORDER BY rowid DESC LIMIT ?)",
                    (MAX_COUNTS,),
                )
        finally:
            connection.close()
    except sqlite3.Error as error:
        LOGGER.warning("Facet counts of %s not saved: %s", project_dir, error)


def fresh_ids(project_dir: Path) -> list[str] | None:
    """The ids of the images of a project, when the index matches ``images.json`` (its labels may not).

    Args:
        project_dir: Folder of the project.

    Returns:
        The ids in the order of the file, or None when the index cannot tell them.
    """
    path = index_path(project_dir)
    if not _ENABLED.is_set() or not path.is_file():
        return None
    stamp = _stamp_text(file_stamp(project_dir / "images.json"))
    try:
        with list_snapshot.Closing(path) as connection:
            meta = _meta(connection)
            if meta.get("version") != VERSION or meta.get("images") != stamp:
                return None
            return [i for (i,) in connection.execute("SELECT id FROM images ORDER BY pos")]
    except sqlite3.Error:
        return None


def open_fresh(project_dir: Path) -> list_snapshot.Snapshot | None:
    """The index of a project when it matches both JSON files now; else None (and it is made again).

    Args:
        project_dir: Folder of the project.

    Returns:
        The snapshot, or None when the index is missing, stale, of another version or damaged.
    """
    path = index_path(project_dir)
    if not _ENABLED.is_set():
        return None
    if not path.is_file():
        schedule(project_dir)
        return None
    stamps = (file_stamp(project_dir / "images.json"), file_stamp(labels_model.annotations_path(project_dir)))
    try:
        with list_snapshot.Closing(path) as connection:
            meta = _meta(connection)
    except sqlite3.Error:
        meta = {}
    fresh = (
        meta.get("version") == VERSION
        and meta.get("images") == _stamp_text(stamps[0])
        and meta.get("labels") == _stamp_text(stamps[1])
    )
    if not fresh:
        schedule(project_dir)
        return None
    task = Task(meta["task"]) if meta.get("task") else None
    classes = json.loads(meta.get("classes", "[]"))
    return list_snapshot.Snapshot(path, task, classes, meta["images"], meta["labels"])


_PENDING: dict[Path, None] = {}
_WAKE = threading.Condition()
_WORKER: list[threading.Thread] = []
_BUSY = threading.Lock()  # held by the worker while it makes an index
_ENABLED = threading.Event()
#: Seconds the worker waits before it reads the files (several writes in a row make one index).
DELAY_SECONDS = 2.5


def install() -> None:
    """Keep the index of every project up to date from now on: the save hooks and the worker.

    The server calls it at start; before, :func:`open_fresh` answers None and nothing is written.
    """
    if labels_saved not in labels_model.SAVE_LISTENERS:
        labels_model.SAVE_LISTENERS.append(labels_saved)
    if schedule not in manifest_module.SAVE_LISTENERS:
        manifest_module.SAVE_LISTENERS.append(schedule)
    if fresh_ids not in manifest_module.IDS_READERS:
        manifest_module.IDS_READERS.append(fresh_ids)
    _ENABLED.set()


def uninstall() -> None:
    """Undo :func:`install` (tests): no hook, no new work for the worker."""
    if fresh_ids in manifest_module.IDS_READERS:
        manifest_module.IDS_READERS.remove(fresh_ids)
    for listeners, hook in (
        (labels_model.SAVE_LISTENERS, labels_saved),
        (manifest_module.SAVE_LISTENERS, schedule),
    ):
        if hook in listeners:
            listeners.remove(hook)  # type: ignore[arg-type]
    _ENABLED.clear()
    with _WAKE:
        _PENDING.clear()


def schedule(project_dir: Path) -> None:
    """Have the worker thread make the index of a project again (once, however many times it is asked).

    Args:
        project_dir: Folder of the project.
    """
    if not _ENABLED.is_set():
        return
    with _WAKE:
        _PENDING[project_dir] = None
        if not _WORKER or not _WORKER[0].is_alive():
            _WORKER[:] = [threading.Thread(target=_work, name="list-index", daemon=True)]
            _WORKER[0].start()
        _WAKE.notify()


def _next_project() -> Path:
    """Wait for a project to index, take it from the queue and mark the worker busy (release ``_BUSY``).

    Returns:
        Its folder.
    """
    with _WAKE:
        while not _PENDING:
            _WAKE.wait()
        project_dir = next(iter(_PENDING))
        del _PENDING[project_dir]
        _BUSY.acquire()
        return project_dir


def _index_once(project_dir: Path) -> None:
    """Make the index of one project, asking again later when its files were still changing.

    Args:
        project_dir: Folder of the project.
    """
    time.sleep(DELAY_SECONDS)
    if not project_dir.is_dir():
        return
    try:
        done = rebuild(project_dir)
    except Exception as error:  # noqa: BLE001 - a cache: the list reads the JSON files meanwhile
        LOGGER.warning("Image list index of %s not made: %s", project_dir, error)
        return
    # no images.json yet: nothing to wait for (the next list asks again)
    if not done and _ENABLED.is_set() and Manifest(project_dir).path.is_file():
        with _WAKE:
            _PENDING.setdefault(project_dir, None)


def _work() -> None:
    """The worker thread: make the index of each project asked for, one at a time."""
    while True:
        project_dir = _next_project()
        try:
            _index_once(project_dir)
        finally:
            _BUSY.release()


def wait_idle(timeout: float = 60.0) -> bool:
    """Wait until the worker has nothing left to index (tests and timing scripts).

    Args:
        timeout: Seconds to wait at most.

    Returns:
        True when the queue emptied in time.
    """
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        with _WAKE:
            idle = not _PENDING and not _BUSY.locked()
        if idle:
            return True
        time.sleep(0.05)
    return False
