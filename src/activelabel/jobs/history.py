"""The finished jobs of the workspace, kept on disk so that the Activity outlives a restart.

Every job that ends (done, failed or canceled), of the job manager and of the training runner alike, is
added as one JSON line to ``<workspace>/jobs/history.jsonl``. The lines are read once, when first needed, and
kept in memory; past ``keep`` jobs the file is rewritten with the newest ``keep`` only, so it never grows
without end.
A damaged line (a power cut in the middle of a write) is skipped.
"""

from __future__ import annotations

import builtins
import json
import logging
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from activelabel.core.storage import write_text

LOG = logging.getLogger(__name__)

#: Finished jobs kept on disk (the Activity pages them, so many stay cheap to show).
KEEP = 20000


class Recordable(Protocol):
    """What the history reads of a job (:class:`activelabel.jobs.jobs.Job` has it)."""

    id: str

    def as_dict(self) -> dict[str, Any]:
        """The job as JSON-ready data."""
        ...


def _parse(line: str) -> dict[str, Any] | None:
    """One line of the file as a job.

    Args:
        line: A line of ``history.jsonl``.

    Returns:
        The job, or None for an empty or damaged line (or one that is not a job).
    """
    try:
        data = json.loads(line)
    except ValueError:
        return None
    return data if isinstance(data, dict) and isinstance(data.get("id"), str) else None


class JobHistory:
    """The finished jobs of the workspace, oldest first, kept in one append-only file."""

    def __init__(
        self, path: Path, keep: int = KEEP, project_name: Callable[[int], str] | None = None
    ) -> None:
        """Bind the history to its file; nothing is read until it is first needed.

        Args:
            path: The ``history.jsonl`` file (its folder is created on the first write).
            keep: Jobs kept; past a quarter more than that, the oldest are dropped from the file.
            project_name: Gives the name of a project by id ('' when it does not exist). A job is recorded
                with the name its project has when it ends, so the Activity can still name it after the
                project is deleted.
        """
        self.path = Path(path)
        self._project_name = project_name
        self._keep = max(1, keep)
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] | None = None

    def record(self, job: Recordable) -> None:
        """Add a finished job (a job recorded again replaces its older line when the file is next rewritten).

        A failure to write is logged and never stops the job's owner.

        Args:
            job: The job that ended.
        """
        entry = job.as_dict()
        name = self._project_name(int(entry.get("project_id") or 0)) if self._project_name else ""
        if name:
            entry["project_name"] = name
        with self._lock:
            entries = self._load()
            entries.pop(entry["id"], None)
            entries[entry["id"]] = entry
            try:
                if len(entries) > self._keep + self._keep // 4:
                    self._rewrite(entries)
                else:
                    self._append(entry)
            except OSError as exc:
                LOG.warning("Could not write the job history %s: %s", self.path, exc)

    def list(self) -> list[dict[str, Any]]:
        """The finished jobs, oldest first.

        Returns:
            Copies of the stored jobs (changing them does not change the history).
        """
        with self._lock:
            return [dict(entry) for entry in self._load().values()]

    def get(self, job_id: str) -> dict[str, Any] | None:
        """One finished job.

        Args:
            job_id: Id of the job.

        Returns:
            A copy of the stored job, or None when the history does not have it.
        """
        with self._lock:
            entry = self._load().get(job_id)
        return dict(entry) if entry is not None else None

    def forget(self, match: Callable[[dict[str, Any]], bool]) -> builtins.list[str]:
        """Take finished jobs out of the history, in memory and in the file (written anew, atomically).

        A failure to write is logged: the jobs stay out of the Activity until the next restart.

        Args:
            match: Tells, for a stored job, whether it goes.

        Returns:
            The ids of the jobs taken out.
        """
        with self._lock:
            entries = self._load()
            gone = [job_id for job_id, entry in entries.items() if match(entry)]
            for job_id in gone:
                del entries[job_id]
            if gone:
                try:
                    write_text(
                        self.path, "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries.values())
                    )
                except OSError as exc:
                    LOG.warning("Could not write the job history %s: %s", self.path, exc)
        return gone

    def _load(self) -> dict[str, dict[str, Any]]:
        """The jobs by id, read from the file the first time (the caller holds the lock).

        Returns:
            The jobs in the order they ended.
        """
        if self._entries is None:
            self._entries = {}
            try:
                lines = self.path.read_text(encoding="utf-8").splitlines()
            except FileNotFoundError:
                lines = []
            except OSError as exc:
                LOG.warning("Could not read the job history %s: %s", self.path, exc)
                lines = []
            for line in lines:
                entry = _parse(line)
                if entry is not None:
                    self._entries.pop(entry["id"], None)
                    self._entries[entry["id"]] = entry
        return self._entries

    def _append(self, entry: dict[str, Any]) -> None:
        """Add one line at the end of the file.

        Args:
            entry: The job.
        """
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def _rewrite(self, entries: dict[str, dict[str, Any]]) -> None:
        """Keep only the newest ``keep`` jobs, in memory and in a file written anew (atomically).

        Args:
            entries: The jobs by id, oldest first (changed in place).
        """
        for job_id in list(entries)[: len(entries) - self._keep]:
            del entries[job_id]
        write_text(self.path, "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries.values()))
