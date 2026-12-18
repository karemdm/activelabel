"""Tests of the security headers (``activelabel.web.core.headers``, #1659)."""

import pytest
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.web.core.app import create_app
from activelabel.web.core.headers import SECURITY_HEADERS
from activelabel.web.core.state import AppState


@pytest.fixture
def client(tmp_path):
    state = AppState(Settings(workspace=tmp_path / "ws"))
    return TestClient(create_app(state=state), base_url="http://127.0.0.1")


@pytest.mark.parametrize("path", ["/", "/static/app.css", "/api/projects", "/no-such-page", "/projects/999"])
def test_every_response_carries_the_security_headers(client, path):
    response = client.get(path)
    for name, value in SECURITY_HEADERS:
        assert response.headers[name] == value


def test_the_headers_forbid_framing_and_sniffing(client):
    headers = client.get("/").headers
    assert headers["x-frame-options"] == "DENY"
    assert headers["content-security-policy"] == "frame-ancestors 'none'"
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["referrer-policy"] == "same-origin"


def test_a_refused_request_carries_them_too(client):
    response = client.get("/api/projects", headers={"Host": "evil.example"})
    assert response.status_code >= 400
    assert response.headers["x-frame-options"] == "DENY"
