"""Values made from files, saved in one JSON file with the stamps of the files they were made from (#3242).

After a start of the server, the first project list opened every ``project.json`` and read the images, labels
and tasks of every project: 5 to 11 s with 300 projects on Windows, where each first open of a file costs
milliseconds. A :class:`StampedFile` keeps such values in one file read once: a value is used again while the
stamps (modification time and size) of its files are the same, and made again otherwise. The file also holds
the version of the application, so values made by another version are not used. Nothing is kept while one
of its files changed in the last two seconds (``RACY_NANOSECONDS``), as for the other read caches.
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Collection
from pathlib import Path
from typing import Any

from activelabel import __version__
from activelabel.core.storage import RACY_NANOSECONDS, DamagedFile, read_json, write_json


def plain(stamp: Any) -> Any:
    """A stamp as it reads back from JSON (tuples become lists), so a saved one compares equal.

    Args:
        stamp: Numbers, None, and lists or tuples of them.

    Returns:
        The same with lists only.
    """
    return json.loads(json.dumps(stamp))


class StampedFile:
    """A JSON file of values by key, each with the stamp of the files it was made from."""

    def __init__(self, path: Path) -> None:
        """A store whose file is read at its first use.

        Args:
            path: The JSON file (it may not exist yet).
        """
        self.path = path
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] | None = None
        self._changed = False

    def _loaded(self) -> dict[str, dict[str, Any]]:
        """The entries, read the first time (none when the file is missing, damaged or of another version).

        Returns:
            Key to ``{"stamp", "value"}``.
        """
        if self._entries is None:
            try:
                saved = read_json(self.path, {})
            except DamagedFile:
                saved = {}
            entries = saved.get("entries") if isinstance(saved, dict) else None
            ok = isinstance(entries, dict) and saved.get("version") == __version__
            self._entries = entries if ok and isinstance(entries, dict) else {}
        return self._entries

    def get(self, key: str, stamp: Any) -> Any | None:
        """The value kept for a key, when it was made from files with this stamp.

        Args:
            key: What the value is of.
            stamp: The stamp of its files now (see :func:`plain`).

        Returns:
            The value (shared: copy it before changing it), or None.
        """
        with self._lock:
            entry = self._loaded().get(key)
        if isinstance(entry, dict) and entry.get("stamp") == plain(stamp):
            return entry.get("value")
        return None

    def put(self, key: str, stamp: Any, value: Any, newest_ns: int) -> None:
        """Keep a value, unless one of its files changed in the last two seconds.

        Args:
            key: What the value is of.
            stamp: The stamp of its files, taken before the value was made.
            value: The value (JSON).
            newest_ns: The latest modification time of its files, in nanoseconds.
        """
        if time.time_ns() - newest_ns < RACY_NANOSECONDS:
            return
        with self._lock:
            self._loaded()[key] = {"stamp": plain(stamp), "value": value}
            self._changed = True

    def save(self, keys: Collection[str] | None = None) -> None:
        """Write the file when a value was kept since it was read; the keys not given are left out.

        Args:
            keys: The keys that still exist (None: all of them).
        """
        with self._lock:
            entries = self._loaded()
            if keys is not None:
                gone = set(entries) - set(keys)
                for key in gone:
                    del entries[key]
                self._changed = self._changed or bool(gone)
            if not self._changed:
                return
            snapshot = dict(entries)
            self._changed = False
        try:
            write_json(self.path, {"version": __version__, "entries": snapshot}, indent=None)
        except OSError:  # a read-only or full disk: made again next time
            pass
