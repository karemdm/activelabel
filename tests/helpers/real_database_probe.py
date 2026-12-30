"""Starts FiftyOne's own database as the app does and ends it (run by test_database_real.py, never by hand).

Prints one JSON line when the database answers and one when it was closed. Without
``FIFTYONE_DATABASE_URI`` FiftyOne attaches to ANY database service of the same user, so this must run only
on a machine where nothing else uses it (the weekly CI job), with ``FIFTYONE_DATABASE_DIR`` set to a folder
of its own.
"""

from __future__ import annotations

import json
import time

import psutil

from activelabel.fiftyone_bridge import database

WAIT = 30.0  # seconds the mongod may take to end after close()


def mongods() -> list[int]:
    """The ``mongod`` processes below this process.

    Returns:
        Their process ids.
    """
    found = []
    for child in psutil.Process().children(recursive=True):
        try:
            if child.name().lower().startswith("mongod"):
                found.append(child.pid)
        except psutil.Error:
            continue
    return found


def main() -> None:
    """Start the database, read it, close it and print what happened."""
    import fiftyone as fo  # noqa: PLC0415 - only after the database module was imported, as the app does

    database.ensure()
    folder = str(fo.config.database_dir)
    started = mongods()
    print(json.dumps({"step": "started", "mongod": started, "datasets": len(fo.list_datasets())}), flush=True)
    database.ensure()  # a second call finds the service and starts nothing new
    again = mongods()
    database.close()
    deadline = time.monotonic() + WAIT
    while time.monotonic() < deadline and any(psutil.pid_exists(pid) for pid in started):
        time.sleep(0.5)
    print(
        json.dumps(
            {
                "step": "closed",
                "same_mongod": again == started,
                "gone": not any(psutil.pid_exists(pid) for pid in started),
                "holders": database.folder_holders(folder),
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
