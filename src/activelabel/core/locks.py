"""One re-entrant lock per folder or file, for the stores that keep their data in JSON files.

Several store objects of the same project (one per request) must serialize their writes, so each store module
asks for the lock of its path: the same path always gives the same lock. Every module that uses this keeps its
own registry (:func:`folder_lock_registry` is called once per module), so two kinds of store never share a
lock and cannot deadlock each other. :class:`KeyLockRegistry` does the same for keys that are not paths (the
admission lock of each project in :class:`~activelabel.jobs.jobs.JobManager`). This module is the only place
that creates these locks.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Hashable
from pathlib import Path


class KeyLockRegistry:
    """Re-entrant locks, one per key (a project id...), created on first use."""

    def __init__(self) -> None:
        """Start with no locks."""
        self._locks: dict[Hashable, threading.RLock] = {}
        self._guard = threading.Lock()

    def lock_for(self, key: Hashable) -> threading.RLock:
        """The lock of a key.

        Args:
            key: What the lock protects.

        Returns:
            The re-entrant lock of that key; the same one every time.
        """
        with self._guard:
            return self._locks.setdefault(key, threading.RLock())


class FolderLockRegistry:
    """The locks of one kind of store, one per resolved path."""

    def __init__(self) -> None:
        """Start with no locks."""
        self._keys = KeyLockRegistry()
        self._resolved: dict[Path, Path] = {}

    def lock_for(self, path: Path) -> threading.RLock:
        """The lock of a folder or file, shared by every store object that uses the same path.

        Resolving a path asks the file system (2 to 5 ms on Windows) and every store object asks for its
        lock, so the Activity of 150 projects spent most of its time there: each spelling is resolved once.

        Args:
            path: the folder or file to lock (resolved, so every spelling of it shares one lock).

        Returns:
            The re-entrant lock of that path; the same one every time.
        """
        spelled = path.absolute()
        resolved = self._resolved.get(spelled)
        if resolved is None:
            resolved = self._resolved.setdefault(spelled, path.resolve())
        return self._keys.lock_for(resolved)


def folder_lock_registry() -> Callable[[Path], threading.RLock]:
    """A new, independent registry of locks.

    Returns:
        Its ``lock_for`` function: ``_lock_for = folder_lock_registry()`` at the top of a store module.
    """
    return FolderLockRegistry().lock_for
