"""FiftyOne's database: started on first use, tried again when it does not start, closed with the server.

Without a ``database_uri`` FiftyOne starts its own database service, a ``mongod`` on ``database_dir``, the
first time a dataset is read. When that ``mongod`` does not start (most often because the ``mongod`` of an
ActiveLabel that was closed abruptly still holds the folder: the new one then fails on ``mongo.log``),
FiftyOne keeps the dead service and every later call tries the default address instead, so nothing works
until the server restarts. :func:`ensure` forgets the dead service, tries once more and, when the second
start fails too, raises :class:`DatabaseNotStarted`, which says what happened and what to do.
:func:`close` stops the service this server started when the server ends.
"""

from __future__ import annotations

import logging
import os
import sys
import threading
from pathlib import Path
from typing import Any

import psutil

from activelabel.core.errors import CodedError
from activelabel.core.optional import FIFTYONE, fo, fo_database

log = logging.getLogger(__name__)
_lock = threading.Lock()  # one start at a time: two at once would start two services
ATTEMPTS = 2  # the first start and one more
#: FiftyOne's module of the database connection (read without importing FiftyOne).
FIFTYONE_DATABASE_MODULE = "fiftyone.core.odm.database"
#: The variable FiftyOne sets once its service answers (later clients connect to that port).
PORT_VARIABLE = "FIFTYONE_PRIVATE_DATABASE_PORT"
STOP_WAIT = 10.0  # seconds the service has to end its mongod when the server ends
#: The processes of the database service this server started: its wrappers and its mongod (see :func:`close`).
_started: dict[str, list[psutil.Process]] = {"wrappers": [], "mongod": []}


class DatabaseNotStarted(CodedError):
    """FiftyOne's database did not start, twice (HTTP 503 at the web layer: it can work after the fix)."""


def ensure() -> None:
    """Connect to FiftyOne's database, starting it on first use; a failed start is tried once more.

    Does nothing on the light install (no FiftyOne).

    Raises:
        DatabaseNotStarted: the database did not start on the second try either; the code is
            ``fiftyone_db_folder_in_use`` (with ``pid`` and ``folder``) when an older ``mongod`` holds the
            folder, else ``fiftyone_db_not_started`` (with ``log``, the database log).
    """
    if not FIFTYONE:
        return
    with _lock:
        for attempt in range(1, ATTEMPTS + 1):
            try:
                fo_database.get_db_conn()
                _remember_service()
                return
            except Exception as exc:  # noqa: BLE001 - any failure of the start: reset and try again
                log.warning(
                    "FiftyOne's database did not start (attempt %s of %s)", attempt, ATTEMPTS, exc_info=True
                )
                _forget_service()
                if attempt == ATTEMPTS:
                    raise not_started(_database_dir()) from exc


def not_started(folder: str) -> DatabaseNotStarted:
    """The error of a database that did not start, with the ``mongod`` that holds its folder, if any.

    Args:
        folder: FiftyOne's ``database_dir`` ("" when FiftyOne connects to an address of its own settings).

    Returns:
        The error (``fiftyone_db_folder_in_use`` or ``fiftyone_db_not_started``).
    """
    holders = folder_holders(folder) if folder else []
    if holders:
        message = (
            f"The FiftyOne database did not start: an older mongod (process {holders[0]}) still uses its "
            f"folder {folder}, probably left by an ActiveLabel that was closed abruptly. End that process "
            "(Task Manager or kill) or restart the computer, then try again."
        )
        return DatabaseNotStarted("fiftyone_db_folder_in_use", message, pid=str(holders[0]), folder=folder)
    database_log = str(Path(folder) / "log" / "mongo.log") if folder else "mongo.log"
    message = (
        "The FiftyOne database did not start (tried twice). Restart ActiveLabel; if it keeps failing, "
        f"read the server log and the database log ({database_log})."
    )
    return DatabaseNotStarted("fiftyone_db_not_started", message, log=database_log)


def folder_holders(folder: str) -> list[int]:
    """The ``mongod`` processes that use a data folder and were not started by this server.

    Args:
        folder: A ``mongod`` data folder.

    Returns:
        Their process ids (empty when there is none or the processes cannot be read).
    """
    target = os.path.normcase(os.path.abspath(folder))
    ours = {child.pid for child in psutil.Process().children(recursive=True)}
    found = []
    for process in psutil.process_iter(["pid", "name", "cmdline"]):
        name, args = process.info.get("name") or "", process.info.get("cmdline") or []
        if not name.lower().startswith("mongod") or process.info["pid"] in ours:
            continue
        if _dbpath(args) == target:
            found.append(int(process.info["pid"]))
    return found


def _dbpath(args: list[str]) -> str:
    """The normalized ``--dbpath`` of a ``mongod`` command line.

    Args:
        args: The command line.

    Returns:
        The folder, or "" when the command line has none.
    """
    for index, arg in enumerate(args[:-1]):
        if arg == "--dbpath":
            return os.path.normcase(os.path.abspath(args[index + 1]))
    return ""


def _database_dir() -> str:
    """FiftyOne's database folder, or "" when it connects to an address (``database_uri``).

    Returns:
        The folder.
    """
    config = fo.config
    return "" if config.database_uri else str(config.database_dir)


def _forget_service() -> None:
    """Disconnect and drop the database service FiftyOne started, so the next call starts a new one.

    A service FiftyOne attached to (another program's) or a port given by a parent process is left alone.
    """
    module: Any = sys.modules.get(FIFTYONE_DATABASE_MODULE)
    if module is None:
        return
    try:
        module._disconnect()
    except Exception:  # noqa: BLE001 - nothing to close is fine
        log.debug("Nothing to disconnect from FiftyOne's database", exc_info=True)
    service = module._db_service
    if service is None:
        return
    _stop(service)
    module._db_service = None
    module._connection_kwargs.pop("port", None)
    os.environ.pop(PORT_VARIABLE, None)


def _stop(service: Any) -> None:
    """Stop a database service (only disconnect when it belongs to another program).

    Args:
        service: FiftyOne's ``DatabaseService``.
    """
    try:
        service.stop()
    except Exception:  # noqa: BLE001 - a service that already ended
        log.debug("FiftyOne's database service had already ended", exc_info=True)


def _remember_service() -> None:
    """Keep the processes of the database service FiftyOne started for this server (once).

    A service FiftyOne attached to (another program's) is not ours: nothing is kept.
    """
    module: Any = sys.modules.get(FIFTYONE_DATABASE_MODULE)
    service = getattr(module, "_db_service", None)
    if _started["mongod"] or service is None or getattr(service, "attached", False) or service.child is None:
        return
    try:
        top = psutil.Process(service.child.pid)
        processes = [top, *top.children(recursive=True)]
        for process in processes:
            kind = "mongod" if process.name().lower().startswith("mongod") else "wrappers"
            _started[kind].append(process)
    except psutil.Error:
        log.debug("Could not read the processes of FiftyOne's database service", exc_info=True)


def _end_mongod() -> None:
    """Make sure the mongod this server started ends once its service was told to stop.

    The service normally ends it; when the service itself was killed (a Ctrl+C or Ctrl+Break reaches every
    process of the console) the mongod is left alone and would hold the database folder, so it is ended
    here. While a wrapper of the service still runs, it serves other programs: their mongod stays.
    """
    _, alive = psutil.wait_procs(_started["mongod"], timeout=STOP_WAIT)
    if alive and not any(_running(wrapper) for wrapper in _started["wrappers"]):
        for process in alive:
            log.info("Ending the FiftyOne database (mongod, process %s) this server started", process.pid)
            try:
                process.terminate()
            except psutil.Error:
                log.debug("The mongod had already ended", exc_info=True)
        psutil.wait_procs(alive, timeout=STOP_WAIT)
    _started["wrappers"].clear()
    _started["mongod"].clear()


def _running(process: psutil.Process) -> bool:
    """Whether a process still runs (a zombie does not).

    Args:
        process: The process.

    Returns:
        True while it runs.
    """
    try:
        return process.is_running() and process.status() != psutil.STATUS_ZOMBIE
    except psutil.Error:
        return False


def close() -> None:
    """Stop the database service this server started (when the server ends), so its ``mongod`` ends with it.

    Nothing happens when FiftyOne was never used (it is not even imported) or when it connects by address.
    """
    if FIFTYONE_DATABASE_MODULE not in sys.modules:
        return
    with _lock:
        _forget_service()
        if _started["mongod"]:
            _end_mongod()
