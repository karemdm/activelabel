"""Settings for the whole test run, applied before any test module (and so before FiftyOne) is imported.

FiftyOne reads its configuration once, when it is first imported, and without a database URI it attaches to
any FiftyOne database service already running for the user — such as the one of the person's real
ActiveLabel, which holds their real datasets. So, outside CI, the tests always run on a ``mongod`` of their
own (see ``tests/helpers/fiftyone_isolation.py``): the URI is set here, and the mongod starts only when a
test that uses FiftyOne (marker ``integration``) is selected. On CI the job provides its own database service
(``FIFTYONE_DATABASE_URI`` with ``CI=true``). Anything else stops the session before a test runs.
"""

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent / "helpers"))  # conftest loads before the pythonpath setting

import fiftyone_isolation as isolation  # noqa: E402 - needs the helpers folder on the path

CI = os.environ.get("CI", "").lower() == "true"
OWN: isolation.OwnDatabase | None = None
if not (CI and os.environ.get("FIFTYONE_DATABASE_URI")):
    HOME = isolation.worker_home(isolation.TESTS_HOME)  # one data folder per xdist worker
    OWN = isolation.OwnDatabase(HOME, isolation.free_port())
    isolation.apply(os.environ, HOME, OWN.port)


#: Per-user folders a test could write to; every test gets them inside the run's temporary folder.
PROFILE_VARIABLES = ("LOCALAPPDATA", "APPDATA", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TORCH_HOME", "HF_HOME")


@pytest.fixture(autouse=True)
def _own_profile(tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep every test out of the person's profile.

    A training environment of a workspace with a long path falls back to ``%LOCALAPPDATA%\activelabel``.
    The tests' workspaces are under the temporary folder, so a test that creates one left a folder in the
    person's real LocalAppData at every run.

    Args:
        tmp_path_factory: Gives the run's temporary folder.
        monkeypatch: Sets the variables for this test only.
    """
    profile = tmp_path_factory.getbasetemp() / "profile"
    for name in PROFILE_VARIABLES:
        monkeypatch.setenv(name, str(profile / name.lower()))


@pytest.fixture(autouse=True)
def _any_workspace_path(monkeypatch: pytest.MonkeyPatch) -> None:
    """Let a run be created under the long temporary folders of a Windows machine.

    Creating a run refuses a training environment folder over the Windows limit (``check_path``, #1091); the
    tests' workspaces are deep in the temporary folder. A test of the refusal puts the real check back.

    Args:
        monkeypatch: Sets the check off for this test only.
    """
    monkeypatch.setattr(
        "activelabel.training.environment.setup.TrainingEnvironment.check_path", lambda self: None
    )


@pytest.fixture(autouse=True)
def _no_stop_grace(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail at once a worker that stopped by itself, instead of after the grace of a real server (#3810).

    A test of the grace sets its own.

    Args:
        monkeypatch: Sets the grace to zero for this test only.
    """
    monkeypatch.setattr("activelabel.training.environment.processes.STOP_GRACE", 0.0)


def pytest_sessionstart(session: pytest.Session) -> None:
    """Stop the run when FiftyOne could reach a database that is not the tests' own.

    Args:
        session: The test session.

    Raises:
        pytest.UsageError: the FiftyOne settings are not safe (see ``fiftyone_isolation.problem``).
    """
    found = isolation.problem(dict(os.environ), OWN.uri if OWN else None, CI)
    if found:
        raise pytest.UsageError(f"Unsafe FiftyOne settings for tests: {found}")


def pytest_collection_finish(session: pytest.Session) -> None:
    """Start the tests' own mongod when a selected test uses FiftyOne, and check FiftyOne's resolved URI.

    Args:
        session: The test session (``session.items``: the tests selected to run).

    Raises:
        pytest.UsageError: FiftyOne was configured with another database before this file ran.
    """
    loaded = sys.modules.get("fiftyone")
    if loaded is not None and OWN is not None and getattr(loaded.config, "database_uri", None) != OWN.uri:
        raise pytest.UsageError("FiftyOne was imported with another database before the tests' own was set.")
    if OWN is not None and any(item.get_closest_marker("integration") for item in session.items):
        OWN.start()


def pytest_unconfigure(config: pytest.Config) -> None:
    """Stop the tests' own mongod.

    Args:
        config: The pytest configuration.
    """
    if OWN is not None:
        OWN.stop()
