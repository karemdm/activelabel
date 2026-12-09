"""The unhandled errors of the interface written to the server log (#849)."""

from __future__ import annotations

import logging
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.web.core.app import create_app


@pytest.fixture
def client(tmp_path: Path) -> TestClient:
    return TestClient(create_app(Settings(workspace=tmp_path / "ws")))


def test_an_interface_error_is_written_to_the_server_log(
    client: TestClient, caplog: pytest.LogCaptureFixture
) -> None:
    body = {
        "kind": "error",
        "message": "x is undefined",
        "source": "/static/js/cv/grid.js",
        "line": 12,
        "column": 7,
        "stack": "at draw (grid.js:12:7)",
        "page": "/projects/3",
    }
    with caplog.at_level(logging.WARNING, logger="activelabel.web.client"):
        response = client.post("/api/client-errors", json=body)
    assert response.status_code == 204
    (record,) = [r for r in caplog.records if r.name == "activelabel.web.client"]
    text = record.getMessage()
    assert "Interface error on /projects/3 at /static/js/cv/grid.js:12:7: x is undefined" in text
    assert "at draw (grid.js:12:7)" in text


def test_a_rejected_promise_needs_only_its_message(client: TestClient) -> None:
    response = client.post(
        "/api/client-errors", json={"kind": "unhandledrejection", "message": "fetch failed"}
    )
    assert response.status_code == 204


@pytest.mark.parametrize(
    "body",
    [
        {"kind": "warning", "message": "x"},
        {"kind": "error", "message": "x" * 2001},
        {"kind": "error", "message": "x", "stack": "s" * 8001},
        {"kind": "error", "message": "x", "line": -1},
    ],
)
def test_an_unknown_kind_or_a_text_too_long_is_refused(client: TestClient, body: dict[str, object]) -> None:
    assert client.post("/api/client-errors", json=body).status_code == 422
