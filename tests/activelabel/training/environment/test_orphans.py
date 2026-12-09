"""Orphan workers left running by an abrupt stop of the server (#812), simulated with a sleeping child."""

import json
import os
import subprocess
import sys

import psutil
import pytest

from activelabel.training.environment import orphans

SLEEPER = [sys.executable, "-c", "import time; time.sleep(120)"]


@pytest.fixture
def sleeper(tmp_path):
    """A harmless child process working in a temporary folder, stopped at the end whatever happens."""
    folder = tmp_path / "r1-abc"
    folder.mkdir()
    proc = subprocess.Popen(SLEEPER, cwd=folder, stdin=subprocess.DEVNULL)
    yield folder, proc
    if proc.poll() is None:
        proc.kill()
    proc.wait()


def _server_gone(folder):
    """Make the marker name a server that ended (same id, another start time: as after a crash)."""
    marker = json.loads((folder / orphans.MARKER).read_text(encoding="utf-8"))
    marker["server"]["started"] -= 3600
    (folder / orphans.MARKER).write_text(json.dumps(marker), encoding="utf-8")


def test_the_marker_names_the_worker_and_the_server_that_started_it(sleeper):
    folder, proc = sleeper
    orphans.record_worker(proc, folder)
    marker = json.loads((folder / orphans.MARKER).read_text(encoding="utf-8"))
    assert marker["pid"] == proc.pid and marker["started"] > 0
    assert marker["server"] == {"pid": os.getpid(), "started": psutil.Process().create_time()}


def test_a_recorded_worker_of_a_server_that_ended_is_found_and_stopped(sleeper):
    folder, proc = sleeper
    orphans.record_worker(proc, folder)
    _server_gone(folder)
    assert not orphans.owned_by_live_server(folder)
    assert proc.pid in [p.pid for p in orphans.live_workers(folder)]  # (a venv launcher also has its child)
    assert orphans.free_folder(folder)
    assert proc.wait(5) is not None and orphans.live_workers(folder) == []


def test_the_worker_of_a_live_server_is_left_running_and_its_folder_kept(sleeper):
    """#846: a second server on the same workspace stopped the training of the first."""
    folder, proc = sleeper
    orphans.record_worker(proc, folder)  # started by this process, which is alive
    assert orphans.owned_by_live_server(folder)
    assert not orphans.free_folder(folder)
    assert proc.poll() is None


def test_an_older_marker_without_its_server_is_an_orphan(sleeper):
    folder, proc = sleeper
    started = psutil.Process(proc.pid).create_time()
    (folder / orphans.MARKER).write_text(json.dumps({"pid": proc.pid, "started": started}), encoding="utf-8")
    assert not orphans.owned_by_live_server(folder)
    assert orphans.free_folder(folder) and proc.wait(5) is not None


def test_a_worker_without_a_marker_is_found_by_its_working_folder(sleeper):
    folder, proc = sleeper
    assert proc.pid in [p.pid for p in orphans.live_workers(folder)]


def test_a_reused_process_id_is_not_taken_for_the_worker(tmp_path):
    folder = tmp_path / "r2-abc"
    folder.mkdir()
    me = psutil.Process()  # alive, but started at another time than the marker says
    marker = {"pid": me.pid, "started": me.create_time() - 3600}
    (folder / orphans.MARKER).write_text(json.dumps(marker), encoding="utf-8")
    assert orphans.live_workers(folder) == [] and orphans.free_folder(folder)


def test_a_broken_or_missing_marker_means_no_worker(tmp_path):
    folder = tmp_path / "r3-abc"
    folder.mkdir()
    assert orphans.live_workers(folder) == []
    (folder / orphans.MARKER).write_text("{not json", encoding="utf-8")
    assert orphans.live_workers(folder) == []
    (folder / orphans.MARKER).write_text("[1, 2]", encoding="utf-8")
    assert orphans.live_workers(folder) == [] and not orphans.owned_by_live_server(folder)


def test_a_worker_that_cannot_be_stopped_keeps_its_folder(sleeper, monkeypatch):
    folder, proc = sleeper
    monkeypatch.setattr(orphans, "stop_workers", lambda workers, timeout=0: False)
    assert not orphans.free_folder(folder)


def test_stop_workers_reports_a_process_that_does_not_exit(sleeper, monkeypatch):
    folder, proc = sleeper
    monkeypatch.setattr(psutil.Process, "kill", lambda self: None)  # as if the kill were refused
    assert not orphans.stop_workers([psutil.Process(proc.pid)], timeout=0.2)
    assert proc.poll() is None


def test_record_worker_only_logs_a_failure(tmp_path, caplog):
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    orphans.record_worker(proc, tmp_path / "missing")  # no folder and the process is gone
    assert "Could not record the worker" in caplog.text
