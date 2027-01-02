"""The ``stale`` counts of the versions of a large project, counted in the background (#3245).

Counting a version against the project reads every current label and hashes it: seconds for tens of thousands
of images. In a large project the list of versions does not wait for it:

- the counts of each version are saved beside it (``datasets/stale/v<N>.json``) with the stamps of the
  files they come from (the labels, the images, the tasks, the project's settings and the version), so after
  a start nothing is counted again while none of them changed;
- after a change the list shows the last saved counts at once with ``stale_checking``, and a worker counts
  them again (one version list at a time), as the leak check does (#3124); the page reads the list again until
  it is done.

A small project is counted in the request, as before: the counts are always the current ones there.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any

from activelabel.core.storage import PROJECT_FILE, cached_read, file_stamp, read_json, write_json
from activelabel.datasets.stale import TASKS_FILE, versions_stale
from activelabel.images.manifest import Manifest
from activelabel.labels.model import annotations_path

log = logging.getLogger(__name__)

BACKGROUND_FROM = 5000  # images from which the counts are made in the background (about 1 s of work)
SAVED_DIR = "stale"

Stamps = list[list[int] | None]


def saved_path(path: Path) -> Path:
    """File of the last counts of a version.

    Args:
        path: the version file (``datasets/v<N>.json``).

    Returns:
        ``datasets/stale/v<N>.json``.
    """
    return path.parent / SAVED_DIR / path.name


def _stamps(project_dir: Path, path: Path) -> Stamps:
    """What the counts of a version are made from, as it is now: the labels, images, tasks, settings, version.

    Args:
        project_dir: folder of the project.
        path: the version file.

    Returns:
        ``[mtime_ns, size]`` of each file (None for a file that does not exist), in a fixed order.
    """
    files = (
        annotations_path(project_dir),
        Manifest(project_dir).path,
        project_dir / TASKS_FILE,  # the tasks a version takes from (#4527)
        project_dir / PROJECT_FILE,  # whether the labels accepted in a batch teach (#4527)
        path,
    )
    return [list(stamp) if stamp else None for stamp in map(file_stamp, files)]


def _read_saved(path: Path) -> dict[str, Any] | None:
    """Saved counts, as written by :func:`_count_and_save`.

    Args:
        path: the file of the saved counts.

    Returns:
        ``{stamps, counts}``, or None when the file is missing or not saved counts.
    """
    data = read_json(path)
    ok = isinstance(data, dict) and "stamps" in data and isinstance(data.get("counts"), dict)
    return data if ok else None


def _count_and_save(project_dir: Path, files: dict[int, Path]) -> None:
    """Count some versions again and save each with what it was made from (the body of the worker).

    A version deleted meanwhile is not written to, nor left with saved counts (#4534).

    Args:
        project_dir: folder of the project.
        files: version number -> its stored file.
    """
    stamps = {n: _stamps(project_dir, p) for n, p in files.items()}  # before: a change meanwhile counts again
    counts = versions_stale(project_dir, files)
    for number, path in files.items():
        if number in counts and path.is_file():
            write_json(saved_path(path), {"stamps": stamps[number], "counts": counts[number]}, indent=None)
            if not path.is_file():  # deleted between the check and the write: no orphan left (#4534)
                saved_path(path).unlink(missing_ok=True)


class _Worker:
    """Counts the versions asked for in the background, one project at a time, each once while it waits."""

    def __init__(self) -> None:
        """An idle worker (its thread starts with the first project asked for)."""
        self._lock = threading.Lock()
        self._waiting: dict[Path, dict[int, Path]] = {}  # project folder -> versions, in the order asked
        self._busy: Path | None = None
        self._idle = threading.Event()
        self._idle.set()

    def ask(self, project_dir: Path, files: dict[int, Path]) -> None:
        """Queue versions of a project, added to those already waiting; none while the project is counted.

        Args:
            project_dir: folder of the project.
            files: version number -> its stored file.
        """
        with self._lock:
            if project_dir == self._busy:
                return  # the page asks again after this round; the stamps tell what is still out of date
            self._waiting.setdefault(project_dir, {}).update(files)
            if self._idle.is_set():
                self._idle.clear()
                threading.Thread(target=self._run, name="activelabel-stale-count", daemon=True).start()

    def _run(self) -> None:
        """Count the waiting projects until none is left."""
        while True:
            with self._lock:
                if not self._waiting:
                    self._busy = None
                    self._idle.set()
                    return
                project_dir = next(iter(self._waiting))
                files = self._waiting.pop(project_dir)
                self._busy = project_dir
            try:
                _count_and_save(project_dir, files)
            except Exception:  # noqa: BLE001 - one broken project must not stop the others
                log.exception("Counting the versions of %s again failed", project_dir)

    def wait(self, timeout: float | None = None) -> bool:
        """Wait until no project waits or is being counted (for tests and shutdown).

        Args:
            timeout: the most seconds to wait (None: no limit).

        Returns:
            True when the worker is idle.
        """
        return self._idle.wait(timeout)


_WORKER = _Worker()


def wait_for_counts(timeout: float | None = None) -> bool:
    """Wait for the counts asked so far to be done (see :class:`_Worker`).

    Args:
        timeout: the most seconds to wait (None: no limit).

    Returns:
        True when no count is waiting or running.
    """
    return _WORKER.wait(timeout)


def stale_now(
    project_dir: Path, files: dict[int, Path], images: int
) -> tuple[dict[int, dict[str, int] | None], bool]:
    """The ``stale`` counts the versions show now, at once, and whether new counts are on their way.

    Args:
        project_dir: folder of the project.
        files: version number -> its stored file.
        images: how many images the project has (a small project is counted in the request).

    Returns:
        ``(counts, checking)``: version number -> its counts (the last saved ones in a large project, None
        before the first count ends), and True when one of them is out of date, which queues a count in the
        background (see :class:`_Worker`).
    """
    if images < BACKGROUND_FROM:
        return dict(versions_stale(project_dir, files)), False
    out: dict[int, dict[str, int] | None] = {}
    late: dict[int, Path] = {}
    for number, path in files.items():
        saved = cached_read(saved_path(path), _read_saved)
        out[number] = dict(saved["counts"]) if saved else None
        if not saved or saved["stamps"] != _stamps(project_dir, path):
            late[number] = path
    if late:
        _WORKER.ask(project_dir, late)
    return out, bool(late)


def forget_saved(path: Path) -> None:
    """Remove the saved counts of a deleted version.

    Args:
        path: the version file.
    """
    saved_path(path).unlink(missing_ok=True)
