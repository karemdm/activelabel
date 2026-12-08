"""One server per workspace: an exclusive lock on ``<workspace>/server.lock`` held while the server runs.

Two servers on the same workspace would overwrite each other's JSON files and stop each other's trainings,
so ``activelabel serve`` takes this lock before it starts and keeps it until it exits. The lock belongs to the
operating system (``msvcrt.locking`` on Windows, ``fcntl.flock`` elsewhere): it is freed when the process
ends, even after a crash, so a lock file left behind never blocks the next start.

The file holds the process id and the address of the server that holds the lock, for the message shown to
a second server. On Windows a locked byte cannot be read by other processes, so the lock covers one byte far
past that text (:data:`LOCK_OFFSET`).
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError

if sys.platform == "win32":
    import msvcrt
else:
    import fcntl

LOCK_FILE = "server.lock"
#: Byte locked on Windows: past the text of the file, so another process can still read who holds the lock.
LOCK_OFFSET = 1 << 30


class WorkspaceInUse(CodedError):
    """Another live server already holds the workspace.

    Attributes:
        code: ``workspace_in_use``.
        params: ``workspace`` (the folder), ``pid`` and ``url`` of the server that holds it (``?`` when its
            lock file cannot be read).
    """

    def __init__(self, workspace: Path, holder: dict[str, Any]) -> None:
        """Build the error.

        Args:
            workspace: The workspace folder.
            holder: What the lock file says about the server that holds it (may be empty).
        """
        pid = holder.get("pid", "?")
        url = holder.get("url", "?")
        super().__init__(
            "workspace_in_use",
            f"The workspace {workspace} is already in use by the server at {url} (process {pid}).",
            workspace=str(workspace),
            pid=pid,
            url=url,
        )


def _try_lock(fd: int) -> bool:
    """Take the exclusive lock of an open lock file without waiting.

    Args:
        fd: The open file descriptor of the lock file.

    Returns:
        True when the lock was taken, False when another process holds it.
    """
    try:
        if sys.platform == "win32":
            os.lseek(fd, LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


def _unlock(fd: int) -> None:
    """Free the lock taken by :func:`_try_lock`.

    Args:
        fd: The open file descriptor of the lock file.
    """
    if sys.platform == "win32":
        os.lseek(fd, LOCK_OFFSET, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:
        fcntl.flock(fd, fcntl.LOCK_UN)


def holder(workspace: Path) -> dict[str, Any]:
    """What the lock file says about the server that holds (or last held) the workspace.

    Args:
        workspace: The workspace folder.

    Returns:
        ``{"pid": ..., "url": ...}``, or an empty dict when the file is missing or not readable.
    """
    try:
        data = json.loads((workspace / LOCK_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


class WorkspaceLock:
    """The exclusive lock of one workspace, held by this process.

    Use :func:`acquire` to take it; :meth:`release` (or leaving the ``with`` block) frees it.

    Attributes:
        workspace: The locked workspace folder.
    """

    def __init__(self, workspace: Path, fd: int) -> None:
        """Wrap a lock already taken.

        Args:
            workspace: The workspace folder.
            fd: The open, locked file descriptor of its lock file.
        """
        self.workspace = workspace
        self._fd: int | None = fd

    def release(self) -> None:
        """Free the lock and close the file (doing it twice does nothing)."""
        if self._fd is None:
            return
        fd, self._fd = self._fd, None
        try:
            _unlock(fd)
        finally:
            os.close(fd)

    def __enter__(self) -> WorkspaceLock:
        """Use the lock in a ``with`` block.

        Returns:
            This lock.
        """
        return self

    def __exit__(self, *exc: object) -> None:
        """Free the lock at the end of the ``with`` block.

        Args:
            *exc: The exception information (ignored).
        """
        self.release()


def acquire(workspace: Path, url: str) -> WorkspaceLock:
    """Take the workspace for this server, or fail when another live server holds it.

    The workspace folder is created when missing. The lock file is not inherited by child processes, so a
    worker started by the server never keeps the workspace locked after the server ends.

    Args:
        workspace: The workspace folder.
        url: The address of this server, written in the lock file for the message of a second server.

    Returns:
        The lock, held until :meth:`WorkspaceLock.release` or the end of the process.

    Raises:
        WorkspaceInUse: Another process holds the lock.
    """
    workspace.mkdir(parents=True, exist_ok=True)
    fd = os.open(workspace / LOCK_FILE, os.O_RDWR | os.O_CREAT, 0o644)
    if not _try_lock(fd):
        os.close(fd)
        raise WorkspaceInUse(workspace, holder(workspace))
    os.ftruncate(fd, 0)
    os.lseek(fd, 0, os.SEEK_SET)
    os.write(fd, json.dumps({"pid": os.getpid(), "url": url}).encode("utf-8"))
    return WorkspaceLock(workspace, fd)
