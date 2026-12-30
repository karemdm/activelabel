"""Tests of FiftyOne's database start: one more try, a clear error, its mongod ends with the server."""

from __future__ import annotations

import os
import subprocess
import sys
import types
from functools import partial
from pathlib import Path

import psutil
import pytest

from activelabel.fiftyone_bridge import database
from activelabel.jobs.jobs import database_failure


class FakeService:
    """A database service of FiftyOne that records being stopped."""

    def __init__(self, pid: int = 0, attached: bool = False) -> None:
        self.child = types.SimpleNamespace(pid=pid) if pid else None
        self.attached = attached
        self.stopped = 0

    def stop(self) -> None:
        self.stopped += 1


class FakeModule:
    """``fiftyone.core.odm.database``: a connection that fails a given number of times."""

    def __init__(self, failures: int) -> None:
        self.failures = failures
        self.calls = 0
        self.disconnects = 0
        self._db_service: FakeService | None = None
        self._connection_kwargs: dict[str, int] = {}

    def get_db_conn(self) -> None:
        self.calls += 1
        if self.calls <= self.failures:
            self._db_service = FakeService()  # FiftyOne keeps the dead service
            self._connection_kwargs["port"] = 1
            raise ProcessLookupError("process PID not found")

    def _disconnect(self) -> None:
        self.disconnects += 1


def install(monkeypatch: pytest.MonkeyPatch, failures: int) -> FakeModule:
    """Put a fake FiftyOne database module in place, both as ``fo_database`` and in ``sys.modules``.

    Args:
        monkeypatch: pytest's monkeypatch.
        failures: how many connections fail before one works.

    Returns:
        The fake module.
    """
    module = FakeModule(failures)
    monkeypatch.setattr(database, "fo_database", module)
    monkeypatch.setitem(sys.modules, database.FIFTYONE_DATABASE_MODULE, module)
    monkeypatch.setattr(database, "_database_dir", lambda: "C:/db")
    monkeypatch.setattr(database, "_started", {"wrappers": [], "mongod": []})
    return module


@pytest.fixture
def fake_module(monkeypatch):
    """Installs the fake FiftyOne database module with the given number of failures."""
    return partial(install, monkeypatch)


def test_a_failed_start_is_forgotten_and_tried_once_more(fake_module, monkeypatch):
    monkeypatch.setenv(database.PORT_VARIABLE, "1")
    module = fake_module(failures=1)
    database.ensure()
    assert module.calls == 2  # the second start worked
    assert module._db_service is None and "port" not in module._connection_kwargs
    assert database.PORT_VARIABLE not in os.environ


def test_two_failed_starts_raise_the_clear_error(fake_module, monkeypatch):
    fake_module(failures=2)
    monkeypatch.setattr(database, "folder_holders", lambda folder: [])
    with pytest.raises(database.DatabaseNotStarted) as caught:
        database.ensure()
    assert caught.value.code == "fiftyone_db_not_started"
    assert caught.value.params == {"log": str(Path("C:/db") / "log" / "mongo.log")}
    assert database_failure(caught.value)


def test_an_older_mongod_on_the_folder_is_named_in_the_error(fake_module, monkeypatch):
    fake_module(failures=2)
    monkeypatch.setattr(database, "folder_holders", lambda folder: [4321])
    with pytest.raises(database.DatabaseNotStarted) as caught:
        database.ensure()
    assert caught.value.code == "fiftyone_db_folder_in_use"
    assert caught.value.params == {"pid": "4321", "folder": "C:/db"}  # a text: no thousands separator
    assert "4321" in str(caught.value)


def test_a_database_by_address_names_no_folder(monkeypatch):
    monkeypatch.setattr(database, "folder_holders", lambda folder: pytest.fail("no folder to look at"))
    error = database.not_started("")
    assert error.code == "fiftyone_db_not_started" and error.params == {"log": "mongo.log"}


def test_a_service_of_another_program_is_only_disconnected(fake_module):
    module = fake_module(failures=0)
    module._db_service = None
    database.close()
    assert module.disconnects == 1 and module._db_service is None


def test_close_stops_the_service_this_server_started(fake_module):
    module = fake_module(failures=0)
    service = FakeService()
    module._db_service = service
    database.close()
    assert service.stopped == 1 and module._db_service is None


def test_close_does_nothing_when_fiftyone_was_never_used(monkeypatch):
    monkeypatch.delitem(sys.modules, database.FIFTYONE_DATABASE_MODULE, raising=False)
    database.close()
    assert database.FIFTYONE_DATABASE_MODULE not in sys.modules, "closing imported FiftyOne"


def sleeper() -> subprocess.Popen[bytes]:
    """A process that waits until it is ended (stands for the mongod)."""
    return subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])


def test_close_ends_the_mongod_its_killed_service_left_behind(fake_module, monkeypatch):
    module = fake_module(failures=0)
    module._db_service = FakeService()
    monkeypatch.setattr(database, "STOP_WAIT", 0.2)
    orphan = sleeper()
    try:
        database._started["mongod"].append(psutil.Process(orphan.pid))  # its wrapper is gone (none kept)
        database.close()
        assert orphan.wait(timeout=10) is not None
        assert database._started == {"wrappers": [], "mongod": []}
    finally:
        orphan.kill()


def test_close_leaves_the_mongod_while_its_service_still_serves_others(fake_module, monkeypatch):
    module = fake_module(failures=0)
    module._db_service = FakeService()
    monkeypatch.setattr(database, "STOP_WAIT", 0.2)
    mongod, wrapper = sleeper(), sleeper()
    try:
        database._started["mongod"].append(psutil.Process(mongod.pid))
        database._started["wrappers"].append(psutil.Process(wrapper.pid))
        database.close()
        assert mongod.poll() is None  # still running: the service decides
    finally:
        mongod.kill()
        wrapper.kill()


def test_the_started_service_processes_are_remembered_by_kind(fake_module, monkeypatch):
    module = fake_module(failures=0)
    wrapper = sleeper()
    try:
        module._db_service = FakeService(pid=wrapper.pid)
        database._remember_service()
        assert [p.pid for p in database._started["wrappers"]] == [wrapper.pid]
        assert database._started["mongod"] == []
    finally:
        wrapper.kill()


def test_an_attached_service_is_not_remembered(fake_module):
    module = fake_module(failures=0)
    module._db_service = FakeService(pid=1, attached=True)
    database._remember_service()
    assert database._started == {"wrappers": [], "mongod": []}


def process(pid: int, name: str, args: list[str]) -> types.SimpleNamespace:
    """A listed process as ``psutil.process_iter`` gives it."""
    return types.SimpleNamespace(info={"pid": pid, "name": name, "cmdline": args})


def test_the_holders_of_a_folder_are_the_mongod_on_it_not_started_here(monkeypatch, tmp_path):
    listed = [
        process(10, "mongod.exe", ["mongod", "--dbpath", str(tmp_path)]),
        process(11, "mongod.exe", ["mongod", "--dbpath", str(tmp_path / "other")]),
        process(12, "python.exe", ["python", "--dbpath", str(tmp_path)]),
        process(13, "mongod", ["mongod", "--dbpath", str(tmp_path)]),
    ]
    monkeypatch.setattr(database.psutil, "process_iter", lambda attrs: listed)
    own = types.SimpleNamespace(children=lambda recursive: [types.SimpleNamespace(pid=13)])
    monkeypatch.setattr(database.psutil, "Process", lambda: own)
    assert database.folder_holders(str(tmp_path)) == [10]


def test_dbpath_reads_the_folder_of_a_command_line():
    assert database._dbpath(["mongod", "--port", "0"]) == ""
    assert database._dbpath(["mongod", "--dbpath"]) == ""
