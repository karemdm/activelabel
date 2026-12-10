"""The commands the training environment runs: quiet captures, logged installs and folder removal.

``capture`` runs a short command and returns its exit code and output; ``run_logged`` runs a long one (pip,
venv) with its output in an install log (rotated once it is large) and stops it, with its child processes,
when the check of the job raises (cancel). ``remove_tree`` removes a folder even with read-only files and
never raises. On Windows the commands open no console window.
"""

from __future__ import annotations

import logging
import os
import shutil
import stat
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import psutil

IS_WINDOWS = sys.platform == "win32"
CheckFn = Callable[[], None]


def _no_window_flags() -> int:
    """Process creation flags that hide the console window on Windows (0 elsewhere).

    Returns:
        The flags for ``subprocess``.
    """
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WINDOWS else 0


def capture(cmd: list[str], timeout: float = 30) -> tuple[int, str]:
    """Run a short command and return (exit code, stdout); (-1, "") when it cannot run.

    Args:
        cmd: command line.
        timeout: seconds before the command is given up.

    Returns:
        The exit code and the standard output (``(-1, "")`` on an OS error or a timeout).
    """
    try:
        done = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=_no_window_flags(),
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return -1, ""
    return done.returncode, done.stdout or ""


LOG = logging.getLogger(__name__)


def _clear_readonly(function: Callable[[str], Any], path: str, *_: Any) -> None:
    """``rmtree`` error handler: clear the read-only flag and retry once (never raises).

    Args:
        function: the function that failed.
        path: path it failed on.
        *_: the exception information given by ``rmtree`` (ignored).
    """
    try:
        os.chmod(path, stat.S_IWRITE)
        function(path)
    except OSError:
        pass


def remove_tree(path: Path) -> None:
    """Remove a folder or file as well as possible, retrying; never raises (a leftover is cleaned later).

    Args:
        path: folder or file to remove (a symbolic link is unlinked, not followed).
    """
    try:
        for _ in range(5):
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path, onexc=_clear_readonly)
            else:
                path.unlink(missing_ok=True)
            if not path.exists():
                return
            time.sleep(0.2)
    except OSError:
        pass
    LOG.warning("Could not remove %s", path)


def kill_tree(proc: subprocess.Popen[str]) -> None:
    """Kill a process and everything it started (pip starts build subprocesses).

    Args:
        proc: the process to kill; it is waited for.
    """
    victims: list[Any] = []
    try:
        parent = psutil.Process(proc.pid)
        victims = [*parent.children(recursive=True), parent]
    except psutil.Error:
        pass
    for p in victims:
        try:
            p.kill()
        except psutil.Error:
            pass
    try:
        proc.kill()
    except OSError:
        pass
    proc.wait()


#: Size above which ``install.log`` is moved to ``install.log.1`` (replacing it) before the next command.
INSTALL_LOG_MAX_BYTES = 2 * 1024 * 1024


def rotate_log(log: Path, max_bytes: int = INSTALL_LOG_MAX_BYTES) -> None:
    """Move a log that grew past ``max_bytes`` to ``<name>.1`` (one older part is kept), so it starts again.

    Args:
        log: the log file (it may not exist).
        max_bytes: size above which the log is moved.
    """
    try:
        if log.stat().st_size <= max_bytes:
            return
        log.replace(log.with_name(log.name + ".1"))
    except OSError:
        return  # missing, or held by another process: it is moved next time


def run_logged(cmd: list[str], log: Path, check: CheckFn, poll: float = 0.5) -> int:
    """Run ``cmd`` appending its output to ``log``; poll ``check`` and kill the process tree if it raises.

    A log that grew past :data:`INSTALL_LOG_MAX_BYTES` is moved aside first (:func:`rotate_log`).

    Args:
        cmd: command line.
        log: file that receives the command and its output.
        check: function called every ``poll`` seconds; it raises to cancel.
        poll: seconds between calls to ``check``.

    Returns:
        The exit code of the process.
    """
    log.parent.mkdir(parents=True, exist_ok=True)
    rotate_log(log, INSTALL_LOG_MAX_BYTES)
    with log.open("a", encoding="utf-8", errors="replace") as out:
        out.write(f"\n$ {' '.join(cmd)}\n")
        out.flush()
        proc = subprocess.Popen(
            cmd,
            stdout=out,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            text=True,
            creationflags=_no_window_flags(),
        )
        try:
            while True:
                try:
                    return proc.wait(timeout=poll)
                except subprocess.TimeoutExpired:
                    check()
        except BaseException:
            kill_tree(proc)
            raise
