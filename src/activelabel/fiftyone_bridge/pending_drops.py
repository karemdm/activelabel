"""FiftyOne datasets of projects deleted for good that still have to be dropped (#3647).

Deleting a project for good drops its dataset in a job. Until that job succeeds the dataset is listed in
``<workspace>/fiftyone_pending_drops.json`` (``{dataset name: project id}``), so a drop that failed (the
database did not answer, the server stopped first) is tried again when the server starts, never forgotten.
Reading the list does not load FiftyOne.
"""

from __future__ import annotations

import threading
from pathlib import Path

from activelabel.core.storage import FORMAT_KEY, read_json, write_json

PENDING_FILE = "fiftyone_pending_drops.json"
_lock = threading.Lock()  # the jobs and the requests change the list one at a time


def _path(workspace: Path) -> Path:
    """The file of the list.

    Args:
        workspace: The workspace folder.

    Returns:
        ``<workspace>/fiftyone_pending_drops.json``.
    """
    return workspace / PENDING_FILE


def _listed(workspace: Path) -> dict[str, int]:
    """Read the list (the caller holds the lock).

    Args:
        workspace: The workspace folder.

    Returns:
        Dataset name to the id the project had (empty when there is none or the file is unreadable).
    """
    data = read_json(_path(workspace), {})
    if not isinstance(data, dict):
        return {}
    return {str(name): int(pid) for name, pid in data.items() if isinstance(pid, int) and name != FORMAT_KEY}


def pending(workspace: Path) -> dict[str, int]:
    """The datasets still to drop (read between the writes, as Windows cannot open a file being replaced).

    Args:
        workspace: The workspace folder.

    Returns:
        Dataset name to the id the project had (empty when there is none or the file is unreadable).
    """
    with _lock:
        return _listed(workspace)


def add(workspace: Path, name: str, project_id: int) -> None:
    """List a dataset to drop.

    Args:
        workspace: The workspace folder.
        name: The dataset.
        project_id: The id the project had.
    """
    with _lock:
        listed = _listed(workspace)
        listed[name] = project_id
        write_json(_path(workspace), listed)


def done(workspace: Path, name: str) -> None:
    """Take a dropped dataset off the list (the file goes with the last one).

    Args:
        workspace: The workspace folder.
        name: The dataset.
    """
    with _lock:
        listed = _listed(workspace)
        if listed.pop(name, None) is None:
            return
        if listed:
            write_json(_path(workspace), listed)
        else:
            _path(workspace).unlink(missing_ok=True)
