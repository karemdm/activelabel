"""Stop a worker as soon as the server that started it is gone (#1931).

A server that stops abruptly (killed from the task manager, console closed) cannot kill its workers. Without
this module a training worker went on alone: it finished the epoch, wrote ``last.pt`` and ``best.pt`` that the
server never recorded, and kept the CPU or GPU busy until the next start. The server names itself in the
worker's environment (:data:`PARENT_VAR`); :func:`start` watches that process on a daemon thread and ends the
worker at once, writing nothing more, when it exits. :func:`parent_alive` lets a worker check it right before
it replaces a checkpoint, so a checkpoint is never written after the server is gone.

Standalone like the workers: only the standard library, so it runs in the training environment.
"""

from __future__ import annotations

import ctypes
import os
import sys
import threading
from collections.abc import Callable

#: Environment variable with the process id of the server that started the worker.
PARENT_VAR = "ACTIVELABEL_PARENT_PID"
#: Exit code of a worker stopped because its server is gone.
EXIT_CODE = 3
#: Seconds between two checks of the server where the operating system cannot wait on a process (not Windows).
POLL = 1.0
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0
INFINITE = 0xFFFFFFFF
ERROR_INVALID_PARAMETER = 87  # OpenProcess of a process id that no longer exists


def parent_pid() -> int:
    """The process id of the server that started this worker.

    Returns:
        The id from :data:`PARENT_VAR`, or 0 when it is missing or not a number (a worker run by hand or by a
        test: nothing is watched).
    """
    try:
        return int(os.environ.get(PARENT_VAR, "0"))
    except ValueError:
        return 0


def pid_alive(pid: int) -> bool:
    """Whether a process id names a running process.

    Args:
        pid: the process id (0 or less names none: treated as alive, nothing to watch).

    Returns:
        ``False`` only when the process surely ended; a process the worker may not inspect counts as alive.
    """
    if pid <= 0:
        return True
    if sys.platform == "win32":
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not handle:
            return ctypes.get_last_error() != ERROR_INVALID_PARAMETER
        try:
            return bool(kernel32.WaitForSingleObject(handle, 0) != WAIT_OBJECT_0)
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:  # PermissionError: it exists but belongs to someone else
        return True
    return True


def parent_alive() -> bool:
    """Whether the server that started this worker is still running.

    Returns:
        ``True`` while it runs, or when no server was named (:func:`parent_pid` is 0).
    """
    return pid_alive(parent_pid())


def wait_windows(pid: int) -> None:
    """Block until a Windows process ends (returns at once when it cannot be opened).

    The handle is opened once, so a process id that Windows gives to a new process later is not mistaken for
    the server.

    Args:
        pid: the process id.
    """
    if sys.platform != "win32":
        return
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
    if not handle:
        if ctypes.get_last_error() == ERROR_INVALID_PARAMETER:
            return  # already gone
        threading.Event().wait()  # not allowed to watch it: never report it gone
    try:
        kernel32.WaitForSingleObject(handle, INFINITE)
    finally:
        kernel32.CloseHandle(handle)


def wait_posix(pid: int, poll: float = POLL) -> None:
    """Block until a process ends or this process gets a new parent, checking every ``poll`` seconds.

    Args:
        pid: the process id.
        poll: seconds between two checks.
    """
    first = os.getppid()
    pause = threading.Event()
    while pid_alive(pid) and os.getppid() == first:
        pause.wait(poll)


def watch(pid: int, on_gone: Callable[[int], object] = os._exit) -> None:
    """Wait for the server to end, then end the worker (runs on the watcher thread).

    Args:
        pid: the process id of the server.
        on_gone: what ends the worker, called with :data:`EXIT_CODE` (``os._exit``: no cleanup and no more
            output, so nothing is written after the server is gone).
    """
    if sys.platform == "win32":
        wait_windows(pid)
    else:
        wait_posix(pid)
    on_gone(EXIT_CODE)


def start() -> threading.Thread | None:
    """Watch the server named in :data:`PARENT_VAR` on a daemon thread.

    Returns:
        The watcher thread, or None when no server was named.
    """
    pid = parent_pid()
    if pid <= 0:
        return None
    thread = threading.Thread(target=watch, args=(pid,), name="parent-watch", daemon=True)
    thread.start()
    return thread


def stop_if_orphan(on_gone: Callable[[int], object] = os._exit) -> None:
    """End the worker now when its server is gone (checked before a checkpoint replaces the previous one).

    Args:
        on_gone: what ends the worker, called with :data:`EXIT_CODE`.
    """
    if not parent_alive():
        on_gone(EXIT_CODE)
