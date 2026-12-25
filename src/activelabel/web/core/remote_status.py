"""What CVAT says about the linked tasks of a project, read at most once a minute."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from activelabel.annotate import credentials
from activelabel.annotations import links
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.sync.registry import get_remote
from activelabel.web.core.state import AppState

REMOTE_TTL = 60.0  # seconds a read of the CVAT tasks/jobs (or its failure) is reused
REMOTE_TIMEOUT = 8.0  # seconds the task list waits for CVAT before showing the tasks without it
_remote_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="activelabel-cvat-status")
_remote_cache: dict[tuple[int, str], tuple[float, dict[str, Any]]] = {}
_remote_lock = threading.Lock()  # requests run in a thread pool: the cache is changed by several at once


def forget_remote(project_id: int) -> None:
    """Drop what was read from CVAT for a project, so the next task list asks CVAT again.

    Args:
        project_id: Id of the project.
    """
    with _remote_lock:
        for key in [k for k in _remote_cache if k[0] == project_id]:
            del _remote_cache[key]


def _remember(key: tuple[int, str], out: dict[str, Any]) -> None:
    """Keep what was read for a project, dropping what an older sync of it read.

    Args:
        key: ``(project id, CVAT project and last sync)``.
        out: What was read (empty for a failure).
    """
    with _remote_lock:
        for old in [k for k in _remote_cache if k[0] == key[0]]:
            del _remote_cache[old]
        _remote_cache[key] = (time.monotonic(), out)


def remote_status(state: AppState, project_id: int, refresh: bool = False) -> dict[str, Any]:
    """CVAT task and jobs (state, stage, assignee) of each linked local task: ``{task id: {...}}``.

    Read from CVAT at most once a minute per project; empty when the project is not linked, CVAT is
    not configured or cannot be reached (the task list must never fail or hang because of CVAT: any
    failure, and a wait longer than ``REMOTE_TIMEOUT``, is remembered for ``REMOTE_TTL`` seconds).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        refresh: Ignore what was read in the last minute and ask CVAT again.

    Returns:
        ``{task id: {...}}``: the remote state of each linked task (empty when unknown). A linked task CVAT
        answered without is ``{"missing": "removed_remote"}``, or ``{"missing": "remote_gone"}`` when the
        CVAT project itself is gone.
    """
    link = links.get_link(state.store.dir(project_id), "cvat")
    tmap: dict[str, Any] = (link or {}).get("tasks") or {}
    if not link or not tmap:
        return {}
    key = (project_id, f"{link['remote_id']}@{link.get('last_sync', '')}")  # a new sync reads again
    with _remote_lock:
        cached = _remote_cache.get(key)
    if cached and not refresh and time.monotonic() - cached[0] < REMOTE_TTL:
        return cached[1]
    settings = credentials.load_settings(state.settings.workspace, "cvat")
    if not credentials.is_configured(settings):
        return {}
    remote = get_remote("cvat")
    try:
        future = _remote_pool.submit(remote.tasks, settings, str(link["remote_id"]))
        found = {rt.id: rt for rt in future.result(timeout=REMOTE_TIMEOUT)}
    except Exception:  # noqa: BLE001 - unreachable, slow, login refused...: the list shows without CVAT
        _remember(key, {})
        return {}
    missing = "removed_remote" if found else _missing_reason(remote, settings, str(link["remote_id"]))
    out: dict[str, Any] = {}
    for local_id, entry in tmap.items():
        rt = found.get(str((entry or {}).get("remote_task", "")))
        if rt is None:
            if missing:
                out[str(local_id)] = {"missing": missing}
            continue
        out[str(local_id)] = {
            "task": rt.id,
            "url": rt.url,
            "jobs": [
                {
                    "n": j.n,
                    "id": j.id,
                    "url": j.url,
                    "state": j.state,
                    "stage": j.stage,
                    "assignee": j.assignee,
                }
                for j in rt.jobs
            ],
        }
    _remember(key, out)
    return out


def _missing_reason(remote: Any, settings: Any, remote_id: str) -> str:
    """Why CVAT listed no task of the linked project: the project is gone, or its tasks were deleted.

    Args:
        remote: The CVAT adapter.
        settings: Address and login of the CVAT server.
        remote_id: The CVAT project id.

    Returns:
        ``remote_gone`` (CVAT answered 404 for the project), ``removed_remote`` (it is there), or an empty
        text when CVAT did not answer (nothing is known).
    """
    try:
        _remote_pool.submit(remote.get, settings, remote_id).result(timeout=REMOTE_TIMEOUT)
    except RemoteNotFound:
        return "remote_gone"
    except Exception:  # noqa: BLE001 - unreachable or slow: say nothing rather than something wrong
        return ""
    return "removed_remote"
