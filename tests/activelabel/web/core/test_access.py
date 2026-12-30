"""With --host beyond loopback, other machines need the run's access token (#903)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.web.core.access import COOKIE, TokenGate, matches, needs_token, new_token
from activelabel.web.core.app import create_app

TOKEN = "fixed-test-token-0001"
BASE = "http://192.168.0.5:8090"


@pytest.fixture
def remote(tmp_path: Path) -> TestClient:
    """A client from another machine (the test client is not loopback) of a server on the network."""
    app = create_app(Settings(workspace=tmp_path / "ws", allowed_hosts=("192.168.0.5",)), access_token=TOKEN)
    return TestClient(app, base_url=BASE, follow_redirects=False)


def test_only_loopback_addresses_need_no_token() -> None:
    for host in ("127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"):
        assert not needs_token(host), host
    for host in ("0.0.0.0", "192.168.0.5", "my-pc.local"):
        assert needs_token(host), host


def test_tokens_are_random_and_compared_exactly() -> None:
    assert new_token() != new_token() and len(new_token()) >= 32
    assert matches(TOKEN, TOKEN) and not matches("other", TOKEN) and not matches(None, TOKEN)


def test_without_the_token_another_machine_gets_401(remote: TestClient) -> None:
    response = remote.get("/api/projects")
    assert response.status_code == 401 and response.json()["code"] == "token_required"
    assert remote.get("/api/projects?token=wrong").status_code == 401
    assert remote.get("/api/projects", cookies={COOKIE: "wrong"}).status_code == 401


def test_the_token_in_the_address_becomes_a_cookie_and_leaves_the_address(remote: TestClient) -> None:
    first = remote.get(f"/?token={TOKEN}&x=1")
    assert first.status_code == 303 and first.headers["location"] == "/?x=1"
    cookie = first.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie and COOKIE in cookie
    assert remote.get("/api/projects", cookies={COOKIE: TOKEN}).status_code == 200


def test_requests_from_this_computer_need_no_token(tmp_path: Path) -> None:
    app = create_app(Settings(workspace=tmp_path / "ws"), access_token=TOKEN)
    gate = next(m for m in app.user_middleware if m.cls is TokenGate)
    assert gate.kwargs == {"token": TOKEN}
    probe = TokenGate(app=None, token=TOKEN)  # type: ignore[arg-type]
    assert probe.local({"client": ("127.0.0.1", 50000)}) and probe.local({"client": ("::1", 50000)})
    assert not probe.local({"client": ("192.168.0.9", 50000)}) and not probe.local({})


def test_without_a_token_the_server_asks_none(tmp_path: Path) -> None:
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")), base_url="http://127.0.0.1:8090")
    assert client.get("/api/projects").status_code == 200


def test_the_cookie_is_secure_only_under_https(tmp_path: Path) -> None:
    app = create_app(Settings(workspace=tmp_path / "ws", allowed_hosts=("192.168.0.5",)), access_token=TOKEN)
    plain = TestClient(app, base_url=BASE, follow_redirects=False).get(f"/?token={TOKEN}")
    assert "secure" not in plain.headers["set-cookie"].lower()
    secure = TestClient(app, base_url=BASE.replace("http", "https"), follow_redirects=False)
    assert "secure" in secure.get(f"/?token={TOKEN}").headers["set-cookie"].lower()
