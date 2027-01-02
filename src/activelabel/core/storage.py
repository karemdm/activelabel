"""Small helpers to keep files consistent on disk.

Every JSON object the workspace writes carries ``format_version`` (:data:`FORMAT_VERSION`), except the files
in :data:`UNVERSIONED_FILES`, which the code before the field read with strict code (an unknown key broke it);
their version is the one of the workspace (``activelabel.workspace.migrations``). Reading is tolerant:
:func:`read_json` drops the field, so stores never see it, and a file without it is version 0.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import fields, is_dataclass
from datetime import UTC, datetime
from functools import lru_cache, partial
from pathlib import Path
from typing import Any

from activelabel.core.locks import folder_lock_registry

RETRIES = 8
RETRY_DELAY = 0.02  # seconds, growing with each attempt (0.02 + 0.04 + ... + 0.14 = about 0.6 s in all)
#: The file of a project folder that holds its name, task and classes.
PROJECT_FILE = "project.json"
#: The folder of a project that caches the thumbnail of each image (``thumbs/<id>.jpg``).
THUMBS_DIR = "thumbs"
FORMAT_KEY = "format_version"
FORMAT_VERSION = 3  # version of the stored data this code writes (see activelabel.workspace.migrations)
# Read by older code as ``cls(**data)`` (project.json) or as a map whose every key is data (links.json, the
# pulled labels of an edit session): one more key would break it, so these carry no format_version.
UNVERSIONED_FILES = frozenset({PROJECT_FILE, "links.json", "pulled.json"})
#: File of a numbered store (dataset versions, runs, models) that keeps the next number: numbers are never
#: reused, even after a delete.
COUNTER_FILE = "counter.json"
#: The folder of the workspace that holds the training environment, the weights cache and the temporary work.
TRAINING_DIR = "training"
#: Files of a run (and, for the configuration and the results, of a model made from it).
RUN_LOG_FILE = "log.txt"
RUN_CONFIG_FILE = "config.yaml"
RUN_SPEC_FILE = "spec.json"
RUN_RESULTS_FILE = "results.json"
MAX_CACHED_READS = 64  # results of :func:`cached_read` and :func:`cached_build` kept (the last used)
#: A file changed less than this long before it is read is not kept by :func:`cached_read`: two writes in the
#: same tick of the file clock, of the same size, would look unchanged.
RACY_NANOSECONDS = 2_000_000_000
_READS_LOCK = threading.Lock()
#: One lock per JSON object file changed in place (``settings.json``): see :func:`update_json_object`.
_object_file_lock = folder_lock_registry()
_READS: dict[tuple[tuple[Path, ...], str], tuple[tuple[tuple[int, int] | None, ...], Any]] = {}


class DamagedFile(ValueError):
    """A JSON file of the workspace cannot be read (cut off or edited by hand).

    A ``ValueError`` so code that already handles unreadable data keeps working; the web layer answers
    it with a readable message instead of a bare server error.

    Attributes:
        file: name of the damaged file (``project.json``).
    """

    def __init__(self, message: str, file: str = "") -> None:
        """Keep the readable message and the name of the file.

        Args:
            message: what the person sees (names the file and how to recover it).
            file: name of the damaged file, e.g. ``project.json``.
        """
        super().__init__(message)
        self.file = file


def now() -> str:
    """Current time, ISO 8601 in UTC (the interface shows it in local time).

    Returns:
        The time as text, to the second, with the UTC offset.
    """
    return datetime.now(UTC).isoformat(timespec="seconds")


def retry[T](action: Callable[[], T]) -> T:
    """Run a file operation, retrying briefly when Windows reports the file as in use.

    On Windows, replacing a file fails while any process (another thread, an antivirus, the search
    indexer) has it open; the condition lasts milliseconds.

    Args:
        action: the file operation; called again when it raises ``PermissionError``.

    Returns:
        Whatever ``action`` returns.

    Raises:
        PermissionError: the file was still in use after the last attempt.
        AssertionError: never in practice; it only tells the type checker the loop always ends.
    """
    for attempt in range(RETRIES):
        try:
            return action()
        except PermissionError:
            if attempt == RETRIES - 1:
                raise
            time.sleep(RETRY_DELAY * (attempt + 1))
    raise AssertionError("unreachable")


def stamped(path: Path, data: Any) -> Any:
    """The data as it is written to ``path``: an object gets ``format_version`` first, unless it has one.

    Args:
        path: the file the data goes to (a name of :data:`UNVERSIONED_FILES` gets no version).
        data: JSON-ready data.

    Returns:
        A new object with :data:`FORMAT_KEY` set to :data:`FORMAT_VERSION` when it had none; ``data`` itself
        for a list, a number, an object that already says its version or an unversioned file.
    """
    if not isinstance(data, dict) or FORMAT_KEY in data or path.name in UNVERSIONED_FILES:
        return data
    return {FORMAT_KEY: FORMAT_VERSION, **data}


def known_fields(cls: type, data: Mapping[str, Any]) -> dict[str, Any]:
    """The entries of ``data`` that are fields of the dataclass ``cls`` (tolerant reading of newer files).

    Args:
        cls: a dataclass.
        data: a stored object, perhaps with fields a newer version added.

    Returns:
        The entries whose key is a field of ``cls``; the others are left out.
    """
    assert is_dataclass(cls)
    names = {f.name for f in fields(cls)}
    return {k: v for k, v in data.items() if k in names}


def write_json(path: Path, data: Any, indent: int | None = 1) -> None:
    """Write JSON atomically: a reader never sees a half-written file, and a power cut keeps the old one.

    The data is flushed to disk before the file replaces the old one. An object gets ``format_version``
    (see :func:`stamped`).

    Args:
        path: file to write (its folder is created).
        data: JSON-ready data.
        indent: spaces per level for a readable file; None for a compact one, about five times faster to
            write (used for the long lists of images).
    """
    write_text(
        path, json.dumps(stamped(path, data), ensure_ascii=False, indent=indent)
    )  # json.dump is slower


def write_text(path: Path, text: str) -> None:
    """Write a text file atomically, as :func:`write_json` does (the caller made the JSON text itself).

    Args:
        path: file to write (its folder is created).
        text: the whole content.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        retry(lambda: os.replace(tmp, path))
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def read_json_object(path: Path) -> dict[str, Any]:
    """Read a JSON file that holds an object.

    Args:
        path: file to read.

    Returns:
        The object (see :func:`read_json`); ``{}`` when there is no file or it holds something else.
    """
    data = read_json(path, {})
    return data if isinstance(data, dict) else {}


def set_enabled_setting(workspace: Path, file_name: str, key: str, on: bool) -> None:
    """Turn a switch of a settings file of the workspace on or off, leaving the rest of the file as it is.

    Args:
        workspace: The workspace folder.
        file_name: The settings file in the workspace (``settings.json``).
        key: The entry that holds the switch.
        on: The new setting, kept as ``{"enabled": on}`` under ``key``.
    """
    update_json_object(workspace / file_name, lambda data: {**data, key: {"enabled": bool(on)}})


def json_object_lock(path: Path) -> threading.RLock:
    """The lock :func:`update_json_object` holds for a file, for a change that reads other files in between.

    It is reentrant: a caller that holds it can still change the file through :func:`update_json_object`.

    Args:
        path: The JSON object file.

    Returns:
        The lock of that file (the same one for every caller).
    """
    return _object_file_lock(path)


def update_json_object(
    path: Path, change: Callable[[dict[str, Any]], dict[str, Any] | None]
) -> dict[str, Any]:
    """Read a JSON object file, change it and write it back, holding the lock of that file the whole time.

    Several modules keep their entries in the same file (``settings.json``: the automatic resume, the cache
    of weights, the accepted licenses), each from a request thread of its own; every one of them changes the
    file through here, so two changes at the same time both stay (one waits for the other).

    Args:
        path: The file (read as :func:`read_json_object`; written atomically, as :func:`write_json`).
        change: Gets the current object and gives the new one, or ``None`` to leave the file as it is.

    Returns:
        The object the file holds after the call.
    """
    with _object_file_lock(path):
        data = read_json_object(path)
        changed = change(dict(data))
        if changed is None:
            return data
        write_json(path, changed)
        return changed


def read_json(path: Path, default: Any = None) -> Any:
    """Read a JSON file, or ``default`` when it does not exist (``format_version`` left out).

    Args:
        path: file to read.
        default: what to return when the file does not exist.

    Returns:
        The parsed JSON, or ``default`` when there is no file. An object comes without :data:`FORMAT_KEY`:
        readers never see it, whatever version wrote the file.

    Raises:
        DamagedFile: the file is damaged (the message names the file and is readable).
    """
    if not path.exists():
        return default
    try:
        data = json.loads(retry(lambda: path.read_text(encoding="utf-8")))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise damaged(path, str(exc)) from exc
    if isinstance(data, dict):
        data.pop(FORMAT_KEY, None)
    return data


def next_number(folder: Path, taken: Sequence[int]) -> int:
    """The number a new entry of a numbered store gets: past the counter and past every entry on disk.

    Args:
        folder: the folder of the store (it holds :data:`COUNTER_FILE`).
        taken: the numbers of the entries on disk.

    Returns:
        The new number (1 for an empty store).
    """
    counter = int((read_json(folder / COUNTER_FILE, {}) or {}).get("next", 1))
    return max([counter, *[n + 1 for n in taken]])


def keep_number(folder: Path, number: int) -> None:
    """Move the counter of a numbered store past a number that is now used.

    Args:
        folder: the folder of the store.
        number: the number just given out.
    """
    write_json(folder / COUNTER_FILE, {"next": number + 1})


def damaged(path: Path, problem: str) -> DamagedFile:
    """The error for a data file that cannot be used, with the readable text every reader gives.

    Args:
        path: the file.
        problem: what is wrong with it (technical, for the log and the ``detail``).

    Returns:
        The error to raise (names the file and how to recover it).
    """
    return DamagedFile(
        f"The file {path.name} is damaged and cannot be read ({problem}). "
        f"Restore it from a backup or remove it: {path}",
        path.name,
    )


def check_shape[T: (dict[str, Any], list[Any])](
    path: Path, data: Any, kind: type[T], keys: Sequence[str] = ()
) -> T:
    """The parsed content of a data file, when it has the shape its reader expects.

    Valid JSON of the wrong shape (a list where an object is kept, an object without its keys) is a damaged
    file too: read as empty, it would be written back over the data it no longer shows.

    Args:
        path: the file the data was read from.
        data: the parsed content.
        kind: ``dict`` or ``list``.
        keys: the keys an object must have.

    Returns:
        ``data`` itself.

    Raises:
        DamagedFile: the content is not a ``kind`` or lacks one of ``keys``.
    """
    if not isinstance(data, kind):
        raise damaged(
            path, f"expected a JSON {'object' if kind is dict else 'list'}, found {type(data).__name__}"
        )
    missing = [key for key in keys if key not in data]
    if missing:
        raise damaged(path, f"missing {', '.join(missing)}")
    return data


def file_stamp(path: Path) -> tuple[int, int] | None:
    """Modification time and size of a file, to tell whether it changed.

    Args:
        path: the file.

    Returns:
        ``(mtime in nanoseconds, size)``, or None when the file cannot be read.
    """
    try:
        info = path.stat()
    except OSError:
        return None
    return info.st_mtime_ns, info.st_size


def file_sha256(path: Path) -> str:
    """SHA-256 of a file, read in chunks (a weights file may be large).

    Args:
        path: the file.

    Returns:
        The digest as 64 lower-case hexadecimal digits.

    Raises:
        OSError: the file cannot be read.
    """
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


@lru_cache(maxsize=4096)
def _absolute_resolved(path: Path) -> Path:
    """:meth:`Path.resolve` of an absolute path, worked out once (#3140).

    On Windows resolving opens the file to ask for its final name: about a millisecond each, eight times per
    project when the project list is made after a start.

    Args:
        path: An absolute path.

    Returns:
        The resolved path.
    """
    return path.resolve()


def _resolved(path: Path) -> Path:
    """The resolved path of a file, the key of what :func:`cached_build` keeps.

    A relative path is resolved each time (its meaning follows the working folder); an absolute one once.

    Args:
        path: The file.

    Returns:
        The resolved path.
    """
    return _absolute_resolved(path) if path.is_absolute() else path.resolve()


def cached_read[T](path: Path, build: Callable[[Path], T], name: str = "") -> T:
    """What ``build`` makes of a file, made again only when the file changed (#902).

    The answer is shared by every caller while the file keeps its modification time and size: treat it as
    read-only. Without the file, ``build`` runs each time (nothing is kept), and a file changed in the last
    two seconds is not kept either (``RACY_NANOSECONDS``: a second write in the same tick of the file clock,
    of the same size, would not change the stamp).

    Args:
        path: the file ``build`` reads.
        build: makes the value from the file.
        name: tells apart two different values made from the same file (defaults to the name of ``build``).

    Returns:
        The value.
    """
    return cached_build((path,), partial(build, path), name or getattr(build, "__qualname__", repr(build)))


def cached_build[T](paths: Sequence[Path], build: Callable[[], T], name: str) -> T:
    """What ``build`` makes of several files, made again only when one of them changed (#1959).

    Same rules as :func:`cached_read`: the answer is shared and read-only, nothing is kept while none of the
    files exists or while one of them changed in the last two seconds. A file that does not exist counts as
    a state of its own (made again once it appears).

    Args:
        paths: the files ``build`` reads.
        build: makes the value.
        name: what the value is, to tell apart two values made from the same files.

    Returns:
        The value.
    """
    stamps = tuple(file_stamp(path) for path in paths)
    present = [stamp for stamp in stamps if stamp is not None]
    if not present:
        return build()
    key = (tuple(_resolved(path) for path in paths), name)
    with _READS_LOCK:
        cached = _READS.get(key)
        if cached is not None and cached[0] == stamps:
            _READS[key] = _READS.pop(key)  # a hit makes it the last used: the oldest use leaves first
            return cached[1]
    value = build()
    if time.time_ns() - max(stamp[0] for stamp in present) < RACY_NANOSECONDS:
        return value
    with _READS_LOCK:
        _READS.pop(key, None)
        _READS[key] = (stamps, value)
        while len(_READS) > MAX_CACHED_READS:
            _READS.pop(next(iter(_READS)))
    return value
