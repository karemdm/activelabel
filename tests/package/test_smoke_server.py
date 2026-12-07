"""Stopping the server of the package smoke test (tests/package/smoke_server.py), #1173."""

import importlib.util
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

_SPEC = importlib.util.spec_from_file_location("smoke_server", Path(__file__).with_name("smoke_server.py"))
assert _SPEC is not None and _SPEC.loader is not None
smoke_server = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(smoke_server)

STOP_SIGNAL = "SIGBREAK" if sys.platform == "win32" else "SIGTERM"
# A stand-in server: it holds a file open like the server holds its log and writes "up" when it is ready.
CHILD = """
import signal, sys, time
log = open(sys.argv[1], "a")
def stop(*_):
    log.close()
    sys.exit(0)
signal.signal(signal.{signal}, {handler})
print("up", flush=True)
while True:   # short sleeps: on Windows a long one is not cut short by Ctrl+Break
    time.sleep(0.05)
"""


def _child(tmp_path: Path, handler: str) -> subprocess.Popen:
    """Start a stand-in server that holds ``tmp_path/held.log`` open.

    Args:
        tmp_path: A folder of the test.
        handler: Python expression for the stop signal: ``stop`` closes the file and exits, ``signal.SIG_IGN``
            ignores it.

    Returns:
        The running process, started in a process group of its own like the real server.
    """
    code = CHILD.format(signal=STOP_SIGNAL, handler=handler)
    flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    proc = subprocess.Popen(
        [sys.executable, "-c", code, str(tmp_path / "held.log")],
        stdout=subprocess.PIPE,
        text=True,
        env={**os.environ},
        creationflags=flags,
    )
    assert proc.stdout is not None and proc.stdout.readline().strip() == "up"
    return proc


def test_stopping_waits_until_the_server_has_closed_its_files(tmp_path: Path) -> None:
    server = _child(tmp_path, "stop")
    try:
        smoke_server.stop_server(server)
        assert server.poll() == 0  # a clean stop, not a kill
        (tmp_path / "held.log").unlink()  # on Windows this fails while the file is still open
    finally:
        if server.poll() is None:
            server.kill()
            server.wait()
        if server.stdout is not None:
            server.stdout.close()


def test_a_server_that_does_not_stop_is_killed_after_the_timeout(tmp_path: Path) -> None:
    server = _child(tmp_path, "signal.SIG_IGN")
    try:
        started = time.time()
        smoke_server.stop_server(server, timeout=1.0)
        assert server.poll() is not None
        assert time.time() - started < 15
    finally:
        if server.poll() is None:
            server.kill()
            server.wait()
        if server.stdout is not None:
            server.stdout.close()


def test_stopping_a_server_that_already_ended_does_nothing(tmp_path: Path) -> None:
    server = _child(tmp_path, "stop")
    smoke_server.stop_server(server)
    smoke_server.stop_server(server)  # no error the second time
    assert server.poll() == 0
    if server.stdout is not None:
        server.stdout.close()


def test_the_smoke_test_no_longer_ignores_a_workspace_it_cannot_remove() -> None:
    source = Path(smoke_server.__file__).read_text(encoding="utf-8")
    assert "ignore_cleanup_errors" not in source


@pytest.mark.skipif(
    sys.platform != "win32", reason="the launcher of a virtual environment is a Windows matter"
)
def test_the_server_starts_in_a_process_group_of_its_own_on_windows() -> None:
    assert smoke_server.subprocess.CREATE_NEW_PROCESS_GROUP  # Ctrl+Break reaches only that group
