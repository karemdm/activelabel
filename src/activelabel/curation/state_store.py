"""A small JSON state file per project and analysis (uniqueness, label checks...), with its own lock.

:class:`ToolJob` is the lifecycle shared by the analysis jobs of the global queue (similarity map, uniqueness,
label checks, evaluations, text search, regrouping, masks from boxes and the check of an own model; #810).
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from activelabel.core.constants import CANCELLED, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.core.storage import now, read_json, write_json

ACTIVE = (QUEUED, RUNNING)

_locks: dict[Path, threading.RLock] = {}
_locks_guard = threading.Lock()


def _lock(path: Path) -> threading.RLock:
    """The lock of one state file (shared by every store of the same file).

    Args:
        path: The state file.

    Returns:
        Its lock.
    """
    with _locks_guard:
        return _locks.setdefault(path.resolve(), threading.RLock())


class StateStore:
    """The state file of one analysis of one project."""

    def __init__(self, project_dir: Path, file_name: str) -> None:
        """Bind the store to a project folder.

        Args:
            project_dir: Folder of the project.
            file_name: Name of the state file in it (``uniqueness.json``...).
        """
        self.path = Path(project_dir) / file_name
        self.lock = _lock(self.path)  # held by whoever reads, changes and writes the state together

    def read(self) -> dict[str, Any]:
        """The state of the last computation.

        Returns:
            The saved state; ``{}`` when it was never computed.
        """
        data = read_json(self.path, {})
        return data if isinstance(data, dict) else {}

    def update(self, **fields: Any) -> dict[str, Any]:
        """Change some fields of the state and save it.

        Args:
            **fields: The fields to set.

        Returns:
            The whole state after the change.
        """
        with self.lock:
            data = {**self.read(), **fields}
            write_json(self.path, data, indent=None)
        return data

    def clear(self) -> None:
        """Delete the state."""
        self.path.unlink(missing_ok=True)


class ToolRunner(Protocol):
    """What :class:`ToolJob` needs of the training runner (the owner of the global queue)."""

    def tool_job(self, job_id: str) -> object | None:
        """A job of the queue.

        Args:
            job_id: Id of the job.

        Returns:
            The job, or None when the queue does not know it (for example after a restart).
        """

    def cancel_tool(self, project_id: int, job_id: str, name: str) -> None:
        """Cancel a job of the queue and stop its worker process.

        Args:
            project_id: Id of the project.
            job_id: Id of the job.
            name: Name of the job's worker process.
        """


class Store(Protocol):
    """A state file with its lock (:class:`StateStore`, ``SimilarityStore``...)."""

    lock: threading.RLock

    def read(self) -> dict[str, Any]:
        """The saved state.

        Returns:
            The state; ``{}`` when nothing was saved.
        """

    def update(self, **fields: Any) -> dict[str, Any]:
        """Change some fields of the state and save it.

        Args:
            **fields: The fields to set.

        Returns:
            The whole state after the change.
        """


class JobRunning(CodedError):
    """A start refused because the same job is already queued or running (HTTP 409 at the web layer)."""


class ToolJob:
    """The lifecycle of one job of the global queue whose state is an entry of a state file.

    The entry holds ``status``, ``job`` (the id in the queue), ``finished``, ``error`` and, for most jobs,
    ``phase``. Every change that depends on the saved state happens under the file's lock: a start checks and
    queues as one step (two starts in a row queue one job), and a job the queue does not know any more (left
    queued or running by a previous start of the app) is recorded as interrupted only after the lock is held,
    so a read never marks a job that is being queued.
    """

    def __init__(
        self,
        lock: threading.RLock,
        read: Callable[[], dict[str, Any]],
        write: Callable[..., dict[str, Any]],
        worker: str,
        running: str,
    ) -> None:
        """Bind the lifecycle to where the entry is kept.

        Args:
            lock: The lock of the state file (held around every read-change-write of the entry).
            read: Returns the entry (``{}`` before the first job).
            write: Changes some fields of the entry (keyword arguments) and returns the whole entry.
            worker: Name of the job's worker process (what cancelling kills).
            running: Code of the :class:`JobRunning` error of a second start.
        """
        self.lock = lock
        self.read = read
        self.write = write
        self.worker = worker
        self.running = running

    @classmethod
    def of(cls, store: Store, worker: str, running: str) -> ToolJob:
        """The lifecycle of a job whose entry is the whole state file.

        Args:
            store: The state file.
            worker: Name of the job's worker process.
            running: Code of the :class:`JobRunning` error of a second start.

        Returns:
            The lifecycle.
        """
        return cls(store.lock, store.read, store.update, worker, running)

    def start(self, runner: ToolRunner, enqueue: Callable[[], str], **fields: Any) -> dict[str, Any]:
        """Save the job as queued and put it in the queue, both under the lock.

        The job reads its state under the same lock before it runs, so it starts only after its id is saved.

        Args:
            runner: The training runner.
            enqueue: Puts the job in the global queue and returns its id.
            **fields: The other fields of the queued entry (``created``, ``error=""``...).

        Returns:
            The entry, queued.

        Raises:
            JobRunning: the job is already queued or running.
        """
        with self.lock:
            if self._settled(runner).get("status") in ACTIVE:
                raise JobRunning(self.running, "This job is already queued or running.")
            self.write(status=QUEUED, **fields)
            return self.write(job=enqueue())

    def state(self, runner: ToolRunner) -> dict[str, Any]:
        """The entry as the interface shows it; a job the queue lost is recorded as interrupted.

        A job that is queued, running or finished is only read (no write, no wait for the lock).

        Args:
            runner: The training runner.

        Returns:
            The entry (``{}`` before the first job).
        """
        data = self.read()
        if not _lost(runner, data):
            return data
        with self.lock:  # a start may be saving it right now: decide once that start is over
            return self._settled(runner)

    def cancel(self, runner: ToolRunner, project_id: int) -> dict[str, Any]:
        """Cancel the job if it is queued or running (its worker is killed; a running job records itself).

        Args:
            runner: The training runner.
            project_id: Id of the project.

        Returns:
            The entry.
        """
        with self.lock:
            data = self._settled(runner)
            if data.get("status") not in ACTIVE:
                return data
            runner.cancel_tool(project_id, str(data.get("job") or ""), self.worker)
            if data.get("status") == QUEUED:
                return self.write(status=CANCELLED, finished=now(), **_cleared(data))
        return data

    def _settled(self, runner: ToolRunner) -> dict[str, Any]:
        """The entry, a lost job recorded as interrupted first (the caller holds the lock).

        Args:
            runner: The training runner.

        Returns:
            The entry.
        """
        data = self.read()
        if _lost(runner, data):
            data = self.write(status=FAILED, error="interrupted", finished=now(), **_cleared(data))
        return data


def _lost(runner: ToolRunner, data: dict[str, Any]) -> bool:
    """Whether an entry says queued or running although the queue does not know its job.

    Args:
        runner: The training runner.
        data: The entry.

    Returns:
        True for a job left by a previous start of the app.
    """
    return data.get("status") in ACTIVE and runner.tool_job(str(data.get("job") or "")) is None


def _cleared(data: dict[str, Any]) -> dict[str, Any]:
    """The fields an ended job resets: its ``phase``, for the jobs that report one.

    Args:
        data: The entry.

    Returns:
        ``{"phase": ""}`` or ``{}``.
    """
    return {"phase": ""} if "phase" in data else {}
