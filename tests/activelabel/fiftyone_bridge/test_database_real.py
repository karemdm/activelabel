"""The database the app starts when FiftyOne has no ``database_uri``: a real ``mongod``, started and ended.

Every other test of the bridge runs on the ``mongod`` the tests start themselves or on the service of the CI
job, so ``database.ensure()`` and ``database.close()`` never meet a real one. This test runs them in a process
of their own, without ``FIFTYONE_DATABASE_URI``. It runs only when ``ACTIVELABEL_REAL_MONGOD=1`` (the weekly
job of ``scheduled-tests.yml``): without a URI FiftyOne attaches to any database service of the same user, so
on a computer where the app is in use it would reach the person's real datasets.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

PROBE = Path(__file__).parents[2] / "helpers" / "real_database_probe.py"
TIMEOUT = (
    600  # seconds: the first start of a mongod on Windows can wait a minute for the performance counters
)

pytestmark = pytest.mark.skipif(
    os.environ.get("ACTIVELABEL_REAL_MONGOD") != "1",
    reason="starts FiftyOne's own database service: only where nothing else uses it (weekly CI job)",
)


def run_probe(folder: Path) -> list[dict[str, object]]:
    """Run the probe with FiftyOne's own database in ``folder``.

    Args:
        folder: Where the database keeps its files.

    Returns:
        The JSON lines the probe printed.
    """
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("FIFTYONE_DATABASE_URI", "FIFTYONE_PRIVATE_DATABASE_PORT")
    }
    env["FIFTYONE_DATABASE_DIR"] = str(folder)
    env["FIFTYONE_DO_NOT_TRACK"] = "true"
    done = subprocess.run(  # noqa: S603 - our own probe and the interpreter of the tests
        [sys.executable, str(PROBE)], env=env, capture_output=True, text=True, timeout=TIMEOUT, check=False
    )
    assert done.returncode == 0, done.stderr[-2000:]
    return [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]


def test_the_app_starts_its_own_mongod_and_ends_it_with_the_server(tmp_path: Path) -> None:
    started, closed = run_probe(tmp_path / "db")
    assert started["step"] == "started" and started["mongod"]  # the database it started answers
    assert closed == {"step": "closed", "same_mongod": True, "gone": True, "holders": []}
    assert (tmp_path / "db").is_dir()
