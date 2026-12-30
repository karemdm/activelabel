"""Tests of ``workers/parent_watch.py`` (#1931: a worker stops when its server is gone)."""

import os
import subprocess
import sys
import threading

import pytest

from activelabel.training.workers import parent_watch


def _ended_pid():
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    return proc.pid


def test_parent_pid_reads_the_variable(monkeypatch):
    monkeypatch.setenv(parent_watch.PARENT_VAR, "123")
    assert parent_watch.parent_pid() == 123
    monkeypatch.setenv(parent_watch.PARENT_VAR, "nope")
    assert parent_watch.parent_pid() == 0
    monkeypatch.delenv(parent_watch.PARENT_VAR)
    assert parent_watch.parent_pid() == 0


def test_pid_alive_tells_a_running_process_from_an_ended_one():
    assert parent_watch.pid_alive(os.getpid())
    assert parent_watch.pid_alive(0)  # nothing named: nothing to watch
    assert not parent_watch.pid_alive(_ended_pid())


def test_start_watches_nothing_without_a_server(monkeypatch):
    monkeypatch.delenv(parent_watch.PARENT_VAR, raising=False)
    assert parent_watch.start() is None
    assert parent_watch.parent_alive()


def test_watch_ends_the_worker_when_the_server_ends():
    server = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE)
    ended = []
    watcher = threading.Thread(target=parent_watch.watch, args=(server.pid, ended.append), daemon=True)
    watcher.start()
    watcher.join(timeout=0.5)
    assert watcher.is_alive() and not ended  # the server still runs: the worker goes on
    server.communicate(b"")
    watcher.join(timeout=10)
    assert ended == [parent_watch.EXIT_CODE]


def test_stop_if_orphan_ends_only_a_worker_whose_server_is_gone(monkeypatch):
    ended = []
    monkeypatch.setenv(parent_watch.PARENT_VAR, str(os.getpid()))
    parent_watch.stop_if_orphan(ended.append)
    assert ended == []
    monkeypatch.setenv(parent_watch.PARENT_VAR, str(_ended_pid()))
    parent_watch.stop_if_orphan(ended.append)
    assert ended == [parent_watch.EXIT_CODE]


def _returns(wait, *args, timeout=10):
    """Whether ``wait(*args)`` comes back within ``timeout`` seconds (an endless loop fails here)."""
    runner = threading.Thread(target=wait, args=args, daemon=True)
    runner.start()
    runner.join(timeout)
    return not runner.is_alive()


@pytest.mark.skipif(sys.platform != "win32", reason="wait_windows uses the Windows API")
def test_wait_windows_returns_for_an_ended_process():
    assert _returns(parent_watch.wait_windows, _ended_pid())


def test_wait_posix_returns_when_the_process_ended():
    assert _returns(parent_watch.wait_posix, _ended_pid(), 0.01)


def test_wait_posix_goes_on_while_the_process_runs():
    server = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        assert not _returns(parent_watch.wait_posix, server.pid, 0.01, timeout=0.3)
    finally:
        server.kill()
        server.wait()


def test_a_worker_process_stops_when_its_server_ends(tmp_path):
    """End to end: a worker started by a server that is then killed exits without writing anything more."""
    marker = tmp_path / "written"
    worker = (
        "import sys, time; sys.path.insert(0, sys.argv[1]); import parent_watch; parent_watch.start();"
        "time.sleep(20); open(sys.argv[2], 'w').close()"
    )
    server = (
        "import os, subprocess, sys;"
        f"env = {{**os.environ, '{parent_watch.PARENT_VAR}': str(os.getpid())}};"
        "p = subprocess.Popen([sys.executable, '-c', sys.argv[1], sys.argv[2], sys.argv[3]], env=env);"
        "print(p.pid, flush=True); sys.stdin.read()"
    )
    folder = os.path.dirname(parent_watch.__file__)
    proc = subprocess.Popen(
        [sys.executable, "-c", server, worker, folder, str(marker)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    child = int(proc.stdout.readline())
    proc.kill()
    proc.wait()
    for _ in range(100):
        if not parent_watch.pid_alive(child):
            break
        threading.Event().wait(0.1)
    assert not parent_watch.pid_alive(child)
    assert not marker.exists()
