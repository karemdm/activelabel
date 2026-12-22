"""Worker processes left running by a server that stopped abruptly (docs/TRAINING.md, "Storage", #812).

Training, export and pre-annotation workers run in their own temporary folder under
``<workspace>/training/tmp``. A clean shutdown kills them, but after a crash (or a console closed, or the
server killed from the task manager) they keep running. At the next start, :meth:`TrainingRunner.recover`
asks this module for the live workers of each leftover folder and stops them before the folder is removed,
so a resumed run never shares its device (GPU memory, run folder) with an invisible older worker.

A worker is recognised by the ``worker.json`` marker written next to it (process id and start time, so a
process id reused by the operating system is not mistaken for it) and by its working folder (a worker
that started just before the crash, before the marker was written). Both checks work on Windows, Linux
and macOS through ``psutil``.

The marker also names the server that started the worker (its process id and start time). While that server
is alive the folder is its own, not an orphan: its workers are left running and the folder is kept, so a
second server started on the same workspace by mistake never stops the trainings of the first (#846).
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
from pathlib import Path
from typing import Any

import psutil

from activelabel.core.storage import write_text

LOG = logging.getLogger(__name__)

#: Marker of the worker of a temporary folder: ``{"pid", "started", "server": {"pid", "started"}}``. Start
#: times are in seconds since the epoch; ``server`` is the process that started the worker (absent in older
#: markers).
MARKER = "worker.json"
#: Largest difference (seconds) between the recorded and the actual start time of the same process.
START_TOLERANCE = 1.0
#: Seconds to wait for a killed worker to exit.
STOP_TIMEOUT = 10.0


def record_worker(proc: subprocess.Popen[str], folder: Path) -> None:
    """Write the marker of a worker in its temporary folder; a failure is only logged.

    Args:
        proc: the worker process, just started.
        folder: its temporary folder (its working folder).
    """
    try:
        started = psutil.Process(proc.pid).create_time()
        server = {"pid": os.getpid(), "started": psutil.Process().create_time()}
        marker = {"pid": proc.pid, "started": started, "server": server}
        write_text(folder / MARKER, json.dumps(marker))
    except (psutil.Error, OSError):
        LOG.warning("Could not record the worker of %s", folder, exc_info=True)


def _marker(folder: Path) -> dict[str, Any]:
    """The marker of a folder.

    Args:
        folder: a temporary folder of a job.

    Returns:
        Its content, or an empty dict when it is missing or not readable.
    """
    try:
        data = json.loads((folder / MARKER).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _alive(entry: Any) -> psutil.Process | None:
    """The live process that a ``{"pid", "started"}`` entry of a marker names.

    Args:
        entry: the entry (anything else, such as None for a missing entry, names no process).

    Returns:
        The process, or None when the entry is not readable, the process ended or its id now belongs to
        another process (a different start time).
    """
    try:
        process = psutil.Process(int(entry["pid"]))
        if abs(process.create_time() - float(entry["started"])) > START_TOLERANCE:
            return None
        return process if process.status() != psutil.STATUS_ZOMBIE else None
    except (ValueError, TypeError, KeyError, psutil.Error):
        return None


def owned_by_live_server(folder: Path) -> bool:
    """Whether the server that started the worker of a folder is still running.

    Args:
        folder: a temporary folder of a job.

    Returns:
        ``True`` when the marker names a server process that is alive (the folder is in use, not an orphan).
    """
    return _alive(_marker(folder).get("server")) is not None


def _inside(path: str | None, folder: Path) -> bool:
    """Whether a working folder is ``folder`` or inside it.

    Args:
        path: working folder of a process (None when it could not be read).
        folder: a temporary folder of a job.

    Returns:
        ``True`` when ``path`` is inside ``folder``.
    """
    if not path:
        return False
    try:
        return Path(path).resolve().is_relative_to(folder.resolve())
    except (OSError, ValueError):
        return False


def live_workers(folder: Path) -> list[psutil.Process]:
    """The processes still running for a temporary folder: its marked worker and any process working in it.

    Args:
        folder: a temporary folder of a job.

    Returns:
        The live processes, without repeats (empty when the folder is free).
    """
    found: dict[int, psutil.Process] = {}
    marked = _alive(_marker(folder))
    if marked is not None:
        found[marked.pid] = marked
    for process in psutil.process_iter(["cwd"]):
        if process.pid not in found and _inside(process.info.get("cwd"), folder):
            found[process.pid] = process
    return list(found.values())


def stop_workers(workers: list[psutil.Process], timeout: float = STOP_TIMEOUT) -> bool:
    """Kill orphan workers and everything they started, and wait for them to exit.

    Args:
        workers: the processes to stop (from :func:`live_workers`).
        timeout: seconds to wait for them to exit.

    Returns:
        ``True`` when every process is gone; ``False`` when one is still running (for example, no
        permission to stop it).
    """
    victims: dict[int, psutil.Process] = {}
    for worker in workers:
        try:
            for child in worker.children(recursive=True):
                victims[child.pid] = child
        except psutil.Error:
            pass
        victims[worker.pid] = worker
    for victim in victims.values():
        try:
            victim.kill()
        except psutil.NoSuchProcess:
            pass
        except psutil.Error:
            LOG.warning("Could not stop the orphan worker %s", victim.pid, exc_info=True)
    _, alive = psutil.wait_procs(list(victims.values()), timeout=timeout)
    return not alive


def free_folder(folder: Path) -> bool:
    """Stop the orphan workers of a temporary folder left by a server that stopped abruptly.

    Args:
        folder: a temporary folder of a job.

    Returns:
        ``True`` when no worker runs in the folder any more (it can be removed); ``False`` when the folder
        belongs to a server that is still running (:func:`owned_by_live_server`; nothing is stopped) or a
        worker could not be stopped (the folder must stay: the worker still uses it).
    """
    if owned_by_live_server(folder):
        LOG.warning("%s belongs to another server that is still running; it is kept", folder)
        return False
    workers = live_workers(folder)
    if not workers:
        return True
    LOG.warning(
        "Stopping %d worker process(es) left running in %s: %s",
        len(workers),
        folder,
        ", ".join(str(w.pid) for w in workers),
    )
    if stop_workers(workers):
        return True
    LOG.error("A worker of %s is still running; its folder is kept", folder)
    return False
