"""The optional parts: FiftyOne is an extra (docs/DEVELOPMENT.md, *Light install*)."""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from activelabel.core import optional

SRC = Path(optional.__file__).resolve().parents[2]
LIGHT_SCRIPT = textwrap.dedent(
    """
    import sys

    sys.modules["fiftyone"] = None  # `import fiftyone` raises ImportError, as in the light install
    from fastapi.testclient import TestClient

    from activelabel.core import optional
    from activelabel.web.core.app import create_app

    assert not optional.FIFTYONE
    client = TestClient(create_app())
    features = client.get("/api/features").json()
    assert features["fiftyone"]["installed"] is False, features
    assert features["fiftyone"]["install"] == optional.FIFTYONE_INSTALL
    assert client.post("/api/projects", json={"name": "P", "task": "detection"}).status_code == 200
    answer = client.post("/api/projects/1/fiftyone", json={})
    assert answer.status_code == 501, answer.text
    assert answer.json()["code"] == "fiftyone_not_installed"
    assert answer.json()["params"]["install"] == optional.FIFTYONE_INSTALL
    print("LIGHT-OK")
    """
)


def test_fiftyone_is_available_in_the_development_environment() -> None:
    assert optional.FIFTYONE is True
    assert optional.fo is not None and optional.F is not None


def test_require_fiftyone_passes_when_installed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(optional, "FIFTYONE", True)
    assert optional.require_fiftyone() is None


def test_require_fiftyone_says_how_to_install_it(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(optional, "FIFTYONE", False)
    with pytest.raises(optional.FeatureMissing) as caught:
        optional.require_fiftyone()
    assert caught.value.code == "fiftyone_not_installed"
    assert caught.value.params == {"install": optional.FIFTYONE_INSTALL}
    assert optional.FIFTYONE_INSTALL in str(caught.value)


def test_version_of_an_installed_and_a_missing_distribution() -> None:
    assert optional.version("pytest")
    assert optional.version("activelabel-no-such-distribution") is None


def test_the_app_runs_without_fiftyone(tmp_path: Path) -> None:
    """A real light install: ``import fiftyone`` fails, the app starts, the FiftyOne features answer 501."""
    env = {
        **os.environ,
        "PYTHONPATH": str(SRC),
        "ACTIVELABEL_WORKSPACE": str(tmp_path / "workspace"),
    }
    done = subprocess.run(
        [sys.executable, "-c", LIGHT_SCRIPT],
        env=env,
        capture_output=True,
        text=True,
        timeout=300,  # importing the app (scikit-learn, FastAPI) takes long on a busy machine
        check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
    assert "LIGHT-OK" in done.stdout


def test_install_command_of_a_released_version_points_at_the_wheel_of_that_release() -> None:
    command = optional.fiftyone_install_command("0.8.0")
    url = "https://github.com/karemdm/activelabel/releases/download/v0.8.0/activelabel-0.8.0-py3-none-any.whl"
    assert command == f'pip install "activelabel[fiftyone] @ {url}"'
    assert "pypi" not in command.lower()


@pytest.mark.parametrize("version", ["0.8.1.dev3+g1a2b3c4", "0.0.0+unknown", "0.8", "0.8.0rc1"])
def test_install_command_of_a_build_that_is_not_a_release_is_the_one_of_a_clone(version: str) -> None:
    assert optional.fiftyone_install_command(version) == 'pip install -e ".[fiftyone]"'


def test_the_install_command_shown_by_the_app_is_built_from_the_running_version() -> None:
    assert optional.FIFTYONE_INSTALL == optional.fiftyone_install_command(optional.__version__)
