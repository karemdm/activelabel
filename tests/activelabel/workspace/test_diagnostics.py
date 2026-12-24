"""The diagnostics package and its scrubbing of secrets and of the home folder (#849)."""

from __future__ import annotations

import io
import json
import sys
import zipfile
from datetime import UTC, datetime
from pathlib import Path

import pytest
from raisers import Raises

from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.workspace import diagnostics
from activelabel.workspace.diagnostics import (
    DiagnosticsInput,
    build,
    environment_variables,
    is_secret_name,
    scrub,
)

HOME = Path("/home/someone") if Path("/").anchor == "/" else Path("C:/Users/someone")
SECRETS = ("hunter2", "s3cr3t-token-value", "abcdef123456", "pass-of-url", "keyring-value")


def members(data: bytes) -> dict[str, str]:
    with zipfile.ZipFile(io.BytesIO(data)) as package:
        return {name: package.read(name).decode("utf-8") for name in package.namelist()}


@pytest.fixture
def no_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: False)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ('"password": "hunter2"', '"password": "***"'),
        ("CVAT_TOKEN=s3cr3t-token-value next", "CVAT_TOKEN=*** next"),
        ("api_key: abcdef123456", "api_key: ***"),
        ("https://user:pass-of-url@cvat.example/api", "https://***@cvat.example/api"),
        ("Authorization: Bearer abcdef123456", "Authorization: *** ***"),
        ("header Bearer abcdef123456 sent", "header Bearer *** sent"),
        ("failed to download with hf_AbCdEfGhIjKlMnOpQrStUvWx today", "failed to download with *** today"),
        ("push to ghp_0123456789abcdefghij0123456789abcdef failed", "push to *** failed"),
        ("a model named hf_small is fine", "a model named hf_small is fine"),
        ("nothing secret here: 42", "nothing secret here: 42"),
    ],
)
def test_secrets_are_masked(text: str, expected: str) -> None:
    assert scrub(text, HOME) == expected


def test_the_home_folder_becomes_a_tilde_in_every_spelling() -> None:
    native = str(HOME / ".activelabel")
    text = f"{native} | {(HOME / 'x').as_posix()} | {json.dumps(str(HOME / 'y'))}"
    out = scrub(text, HOME)
    assert "someone" not in out
    assert out.startswith("~")


def test_the_short_spelling_of_the_home_folder_becomes_a_tilde_too(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(diagnostics, "short_path", lambda path: r"C:\Users\SOMEON~1")
    text = r"C:\Users\SOMEON~1\AppData\Local\Temp\x | C:/Users/SOMEON~1/y | C:\\Users\\SOMEON~1\\z"
    out = scrub(text, HOME)
    assert "SOMEON" not in out
    assert out == r"~\AppData\Local\Temp\x | ~/y | ~\\z"


@pytest.mark.skipif(sys.platform != "win32", reason="short names exist only on Windows")
def test_the_short_spelling_of_a_real_folder_is_read(tmp_path: Path) -> None:
    folder = tmp_path / "a folder with a long name"
    folder.mkdir()
    short = diagnostics.short_path(folder)
    assert short is None or Path(short).resolve() == folder.resolve()


def test_there_is_no_short_spelling_outside_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(diagnostics.sys, "platform", "linux")
    assert diagnostics.short_path(Path("/home/someone")) is None


def test_secret_names_are_recognised() -> None:
    assert (
        is_secret_name("ACTIVELABEL_CVAT_PASSWORD")
        and is_secret_name("hf_token")
        and is_secret_name("API_KEY")
    )
    assert not is_secret_name("ACTIVELABEL_WORKSPACE")


def test_only_the_variables_of_activelabel_and_fiftyone_go_and_secrets_are_masked() -> None:
    environ = {
        "ACTIVELABEL_WORKSPACE": "/data/ws",
        "ACTIVELABEL_CVAT_PASSWORD": "hunter2",
        "FIFTYONE_DATABASE_URI": "mongodb://u:pass-of-url@host",
        "AWS_SECRET_ACCESS_KEY": "s3cr3t-token-value",
        "PATH": "/usr/bin",
    }
    assert environment_variables(environ) == {
        "ACTIVELABEL_CVAT_PASSWORD": "***",
        "ACTIVELABEL_WORKSPACE": "/data/ws",
        "FIFTYONE_DATABASE_URI": "mongodb://u:pass-of-url@host",  # its user and password go in scrub()
    }


def make_workspace(root: Path) -> Path:
    workspace = root / "ws"
    (workspace / "logs").mkdir(parents=True)
    (workspace / "logs" / "activelabel.log").write_text(
        f"ERROR activelabel.jobs.jobs: failed in {HOME / '.activelabel'}\npassword=hunter2\n",
        encoding="utf-8",
    )
    (workspace / "logs" / "activelabel.log.1").write_text("older part\n", encoding="utf-8")
    (workspace / "format.json").write_text('{"format_version": 3}', encoding="utf-8")
    (workspace / "queue.json").write_text('{"items": []}', encoding="utf-8")
    (workspace / "tools.json").write_text(
        '{"cvat": {"user": "me", "password": "keyring-value"}}', encoding="utf-8"
    )
    training = workspace / "training"
    training.mkdir()
    (training / "install.log").write_text(
        "$ pip install https://u:pass-of-url@mirror/simple\n", encoding="utf-8"
    )
    (training / "install.log.1").write_text("older install\n", encoding="utf-8")
    (training / "env.json").write_text(json.dumps({"path": str(HOME / "train-env")}), encoding="utf-8")
    return workspace


def test_the_package_holds_the_logs_files_jobs_and_integrity_without_secrets(
    tmp_path: Path, no_environment: None
) -> None:
    workspace = make_workspace(tmp_path)
    project = tmp_path / "project"
    project.mkdir()
    source = DiagnosticsInput(
        workspace=workspace,
        features={"training_environment": {"path": str(HOME / "train-env")}},
        jobs=[{"id": "j1", "kind": "demo", "status": "failed", "params": {"token": "s3cr3t-token-value"}}],
        projects=[(1, "Cats", project)],
        environ={"ACTIVELABEL_CVAT_PASSWORD": "hunter2", "ACTIVELABEL_HF_TOKEN": "abcdef123456"},
        home=HOME,
    )
    files = members(build(source, now=datetime(2026, 1, 2, tzinfo=UTC)))
    assert set(files) == {
        "summary.json",
        "environment.json",
        "jobs.json",
        "integrity.json",
        "format.json",
        "queue.json",
        "logs/activelabel.log",
        "logs/activelabel.log.1",
        "training/install.log",
        "training/install.log.1",
        "training/env.json",
    }
    everything = "\n".join(files.values())
    for secret in SECRETS:
        assert secret not in everything
    assert "someone" not in everything
    assert "~" in files["logs/activelabel.log"] and "~" in files["training/env.json"]
    summary = json.loads(files["summary.json"])
    assert summary["created"] == "2026-01-02T00:00:00+00:00" and summary["activelabel"]
    integrity = json.loads(files["integrity.json"])
    assert integrity[0]["id"] == 1 and integrity[0]["name"] == "Cats" and "ok" in integrity[0]["report"]
    assert json.loads(files["environment.json"]) == {
        "ACTIVELABEL_CVAT_PASSWORD": "***",
        "ACTIVELABEL_HF_TOKEN": "***",
    }


def test_a_project_that_cannot_be_checked_says_why(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, no_environment: None
) -> None:
    monkeypatch.setattr(diagnostics, "check_project", Raises(OSError("disk gone")))
    source = DiagnosticsInput(workspace=tmp_path, projects=[(2, "Dogs", tmp_path)], environ={}, home=HOME)
    (entry,) = json.loads(members(build(source))["integrity.json"])
    assert entry == {"id": 2, "name": "Dogs", "error": "OSError: disk gone"}


def test_the_training_environment_adds_pip_freeze_and_device_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(TrainingEnvironment, "device_info", lambda self: {"torch": "2.0", "cuda": False})
    monkeypatch.setattr(
        diagnostics,
        "capture",
        lambda cmd, timeout=30: (0, "torch==2.0\n-e git+https://u:pass-of-url@host/r\n"),
    )
    files = members(build(DiagnosticsInput(workspace=tmp_path, environ={}, home=HOME)))
    assert files["training/pip-freeze.txt"].startswith("torch==2.0")
    assert "pass-of-url" not in files["training/pip-freeze.txt"]
    assert json.loads(files["training/device_info.json"]) == {"torch": "2.0", "cuda": False}


def test_a_failed_pip_freeze_is_said(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: True)
    monkeypatch.setattr(TrainingEnvironment, "device_info", lambda self: {})
    monkeypatch.setattr(diagnostics, "capture", lambda cmd, timeout=30: (1, ""))
    files = members(build(DiagnosticsInput(workspace=tmp_path, environ={}, home=HOME)))
    assert files["training/pip-freeze.txt"] == "pip freeze failed (exit code 1)\n"
