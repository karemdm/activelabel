"""The diagnostics package download (#849)."""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.web.core.app import create_app


def test_the_package_is_a_zip_download_with_the_integrity_of_each_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(TrainingEnvironment, "exists", lambda self: False)
    monkeypatch.setenv("ACTIVELABEL_CVAT_PASSWORD", "hunter2")
    app = create_app(Settings(workspace=tmp_path / "ws"))
    state = app.state.activelabel
    project = state.store.create("Cats", "", "classification", ["cat"])
    with TestClient(app) as client:
        response = client.get("/api/diagnostics")
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert response.headers["content-disposition"].startswith(
        'attachment; filename="activelabel-diagnostics-'
    )
    with zipfile.ZipFile(io.BytesIO(response.content)) as package:
        names = set(package.namelist())
        integrity = json.loads(package.read("integrity.json"))
        everything = b"".join(package.read(n) for n in names)
    assert {"summary.json", "jobs.json", "environment.json", "integrity.json"} <= names
    assert [entry["id"] for entry in integrity] == [project.id]
    assert b"hunter2" not in everything
