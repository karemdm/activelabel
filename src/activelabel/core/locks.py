"""One re-entrant lock per folder or file, for the stores that keep their data in JSON files.

Several store objects of the same project (one per request) must serialise their writes, so each store module
asks for the lock of its path: the same path always gives the same lock. Every module that uses this keeps its
own registry (:func:`folder_lock_registry` is called once per module), so two kinds of store never share a
lock and cannot deadlock each other.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from pathlib import Path


class FolderLockRegistry:
    """The locks of one kind of store, one per resolved path."""

    def __init__(self) -> None:
        """Start with no locks."""
        self._locks: dict[Path, threading.RLock] = {}
        self._guard = threading.Lock()

    def lock_for(self, path: Path) -> threading.RLock:
        """The lock of a folder or file, shared by every store object that uses the same path.

        Args:
            path: the folder or file to lock (resolved, so every spelling of it shares one lock).

        Returns:
            The re-entrant lock of that path; the same one every time.
        """
        with self._guard:
            return self._locks.setdefault(path.resolve(), threading.RLock())


def folder_lock_registry() -> Callable[[Path], threading.RLock]:
    """A new, independent registry of locks.

    Returns:
        Its ``lock_for`` function: ``_lock_for = folder_lock_registry()`` at the top of a store module.
    """
    return FolderLockRegistry().lock_for
