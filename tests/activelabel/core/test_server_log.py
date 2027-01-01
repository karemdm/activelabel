"""The server log in the workspace and the quieter access log (#849)."""

from __future__ import annotations

import logging
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from raisers import Raises

from activelabel.core import server_log
from activelabel.core.constants import DONE, FAILED
from activelabel.jobs.jobs import JobManager


@pytest.fixture
def logged(tmp_path: Path) -> Iterator[Path]:
    handler = server_log.install(tmp_path)
    try:
        yield server_log.log_path(tmp_path)
    finally:
        server_log.uninstall(handler)


def access(method: str, status: int) -> logging.LogRecord:
    return logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        __file__,
        1,
        '%s - "%s %s HTTP/%s" %d',
        ("127.0.0.1:1", method, "/api/queue", "1.1", status),
        None,
    )


def test_the_log_is_in_the_logs_folder_of_the_workspace(tmp_path: Path) -> None:
    assert server_log.log_path(tmp_path) == tmp_path / "logs" / "activelabel.log"


def test_a_failed_job_writes_its_traceback_to_the_log_of_the_workspace(logged: Path) -> None:
    job = JobManager().submit(1, "demo", Raises(ValueError("broken label file")))
    end = time.time() + 5
    while job.status not in (DONE, FAILED) and time.time() < end:
        time.sleep(0.01)
    assert job.status == FAILED
    text = logged.read_text(encoding="utf-8")
    assert "ERROR activelabel.jobs.jobs" in text
    assert "Traceback" in text and "ValueError: broken label file" in text


def test_info_messages_of_activelabel_are_written(logged: Path) -> None:
    logging.getLogger("activelabel.workspace.migrations").info("workspace migrated")
    assert "INFO activelabel.workspace.migrations: workspace migrated" in logged.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("method", "status", "kept"),
    [
        ("GET", 200, False),
        ("GET", 304, False),
        ("GET", 404, True),
        ("GET", 500, True),
        ("POST", 200, True),
        ("delete", 204, True),
        ("PATCH", 200, True),
    ],
)
def test_the_access_log_keeps_changes_and_errors_only(method: str, status: int, kept: bool) -> None:
    assert server_log.QuietAccess().filter(access(method, status)) is kept


def test_a_line_of_another_shape_is_not_dropped() -> None:
    record = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, "started", None, None)
    assert server_log.QuietAccess().filter(record) is True


def test_the_access_log_is_quieted_once_however_many_servers_start(tmp_path: Path) -> None:
    handlers = [server_log.install(tmp_path / "a"), server_log.install(tmp_path / "b")]
    for handler in handlers:
        server_log.uninstall(handler)
    filters = logging.getLogger("uvicorn.access").filters
    assert sum(isinstance(f, server_log.QuietAccess) for f in filters) == 1


def test_uninstall_stops_writing_and_releases_the_file(tmp_path: Path) -> None:
    handler = server_log.install(tmp_path)
    logging.getLogger("activelabel").warning("before")
    server_log.uninstall(handler)
    logging.getLogger("activelabel").warning("after")
    path = server_log.log_path(tmp_path)
    assert "after" not in path.read_text(encoding="utf-8")
    path.unlink()  # closed: Windows lets it go


def test_the_file_turns_over_and_keeps_a_few_older_ones(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(server_log, "MAX_BYTES", 300)
    handler = server_log.install(tmp_path)
    try:
        for i in range(60):
            logging.getLogger("activelabel").warning("line %d %s", i, "x" * 40)
    finally:
        server_log.uninstall(handler)
    names = sorted(p.name for p in (tmp_path / "logs").iterdir())
    assert names == ["activelabel.log", *(f"activelabel.log.{n}" for n in range(1, server_log.BACKUPS + 1))]


def test_a_line_break_in_a_logged_value_cannot_forge_a_line(tmp_path: Path) -> None:
    handler = server_log.install(tmp_path)
    forged = "C:\\nope\n2027-01-01 09:59:59,999 ERROR uvicorn.access: FORGED\r\x1b[31m\u2028x"
    try:
        logging.getLogger("activelabel").warning("path=%s", forged)
    finally:
        server_log.uninstall(handler)
    lines = server_log.log_path(tmp_path).read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    assert "\\n2027-01-01 09:59:59,999 ERROR uvicorn.access: FORGED\\r\\x1b[31m\\u2028x" in lines[0]
    assert "\x1b" not in lines[0]


def test_a_traceback_keeps_its_lines(tmp_path: Path) -> None:
    handler = server_log.install(tmp_path)
    try:
        try:
            raise ValueError("boom")
        except ValueError:
            logging.getLogger("activelabel").exception("failed")
    finally:
        server_log.uninstall(handler)
    lines = server_log.log_path(tmp_path).read_text(encoding="utf-8").splitlines()
    assert "Traceback" in lines[1]
