"""shell"""

import os
import stat
import subprocess
import sys
import time
from functools import partial
from pathlib import Path

import psutil
import pytest

from activelabel.training.environment import shell


def nothing():
    pass


def test_remove_tree_clears_read_only_and_never_raises(tmp_path):
    folder = tmp_path / "x"
    (folder / "sub").mkdir(parents=True)
    locked = folder / "sub" / "f.txt"
    locked.write_text("1")
    os.chmod(locked, stat.S_IREAD)
    shell.remove_tree(folder)
    assert not folder.exists()
    shell.remove_tree(tmp_path / "missing")  # nothing to remove: no error


def test_remove_tree_gives_up_quietly(tmp_path, monkeypatch):
    folder = tmp_path / "stuck"
    folder.mkdir()
    monkeypatch.setattr(shell.shutil, "rmtree", lambda *a, **k: None)
    monkeypatch.setattr(shell.time, "sleep", lambda s: None)
    shell.remove_tree(folder)  # still there, no exception
    assert folder.exists()


class FakeProc:
    pid = 1234

    def __init__(self):
        self.waits = 0

    def wait(self, timeout=None):
        self.waits += 1
        raise subprocess.TimeoutExpired("pip", timeout)


class Cancelled(Exception):
    pass


def _cancel_on_second_call(calls):
    """A ``check`` that cancels on its second call."""
    calls.append(1)
    if len(calls) == 2:
        raise Cancelled


#: A process that starts one of its own (as pip starts its builds) and says its id.
GRANDCHILD = (
    "import subprocess, sys, time\n"
    "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
    "print(child.pid, flush=True)\n"
    "time.sleep(60)\n"
)


def test_kill_tree_stops_the_process_and_the_one_it_started():
    parent = subprocess.Popen([sys.executable, "-c", GRANDCHILD], stdout=subprocess.PIPE, text=True)
    try:
        child_pid = int((parent.stdout.readline() or "0").strip())
        assert psutil.pid_exists(child_pid)
        shell.kill_tree(parent)
        assert parent.poll() is not None
        deadline = time.monotonic() + 10
        while psutil.pid_exists(child_pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not psutil.pid_exists(child_pid) or psutil.Process(child_pid).status() == psutil.STATUS_ZOMBIE
    finally:
        parent.kill()
        parent.stdout.close()


def test_kill_tree_ignores_a_process_that_is_gone():
    process = subprocess.Popen([sys.executable, "-c", "pass"])
    process.wait()
    shell.kill_tree(process)


def test_cancel_kills_process_tree(tmp_path, monkeypatch):
    proc = FakeProc()
    killed = []
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: proc)
    monkeypatch.setattr(shell, "kill_tree", killed.append)
    calls: list = []
    check = partial(_cancel_on_second_call, calls)
    log = tmp_path / "t" / "install.log"
    with pytest.raises(Cancelled):
        shell.run_logged(["pip", "install", "x"], log, check, poll=0.01)
    assert killed == [proc] and proc.waits == 2
    assert "pip install x" in log.read_text()


class _Done:
    """A process that ends with exit code 3."""

    def wait(self, timeout=None):
        return 3


def test_run_logged_returns_exit_code(tmp_path, monkeypatch):
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: _Done())
    assert shell.run_logged(["x"], tmp_path / "l.log", nothing) == 3


def test_a_large_install_log_is_moved_aside_and_starts_again(tmp_path: Path) -> None:
    log = tmp_path / "install.log"
    log.write_text("old " * 100, encoding="utf-8")
    (tmp_path / "install.log.1").write_text("older", encoding="utf-8")
    shell.rotate_log(log, max_bytes=100)
    assert not log.exists()
    assert (tmp_path / "install.log.1").read_text(encoding="utf-8").startswith("old ")


def test_a_small_or_missing_install_log_is_left_alone(tmp_path: Path) -> None:
    log = tmp_path / "install.log"
    shell.rotate_log(log, max_bytes=100)
    log.write_text("short", encoding="utf-8")
    shell.rotate_log(log, max_bytes=100)
    assert log.read_text(encoding="utf-8") == "short" and not (tmp_path / "install.log.1").exists()


def test_each_install_command_rotates_the_log_first(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    log = tmp_path / "install.log"
    log.write_text("x" * 50, encoding="utf-8")
    monkeypatch.setattr(shell, "INSTALL_LOG_MAX_BYTES", 10)
    code = shell.run_logged([sys.executable, "-c", "print('done')"], log, lambda: None)
    assert code == 0
    assert (tmp_path / "install.log.1").read_text(encoding="utf-8") == "x" * 50
    assert "done" in log.read_text(encoding="utf-8")
