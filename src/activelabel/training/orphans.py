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
"""

from __future__ import annotations

import json
import logging
import subprocess
from pathlib import Path

import psutil

LOG = logging.getLogger(__name__)

#: Marker of the worker of a temporary folder: ``{"pid", "started"}`` (start time in seconds since the epoch).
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
        (folder / MARKER).write_text(json.dumps({"pid": proc.pid, "started": started}), encoding="utf-8")
    except (psutil.Error, OSError):
        LOG.warning("Could not record the worker of %s", folder, exc_info=True)


def _marked(folder: Path) -> psutil.Process | None:
    """The live process that the marker of a folder names.

    Args:
        folder: a temporary folder of a job.

    Returns:
        The process, or None when there is no readable marker, the process ended or its id now belongs to
        another process (a different start time).
    """
    try:
        data = json.loads((folder / MARKER).read_text(encoding="utf-8"))
        process = psutil.Process(int(data["pid"]))
        if abs(process.create_time() - float(data["started"])) > START_TOLERANCE:
            return None
        return process if process.status() != psutil.STATUS_ZOMBIE else None
    except (OSError, ValueError, TypeError, KeyError, psutil.Error):
        return None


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
    marked = _marked(folder)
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
        ``True`` when no worker runs in the folder any more (it can be removed); ``False`` when a worker
        could not be stopped (the folder must stay: the worker still uses it).
    """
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
