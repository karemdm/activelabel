"""The annotation-tool settings API and the tool helpers of the session routes."""

from __future__ import annotations

from pathlib import Path

import pytest
from api_client import make_client
from fastapi.testclient import TestClient

from activelabel.sync.contract import TOOLS
from activelabel.web.core import annotation_tools
from activelabel.web.core.errors import ApiError


@pytest.fixture(autouse=True)
def _no_real_keyring(fake_keyring) -> None:
    """No test of this file may reach the real system keyring."""


def _client(tmp_path: Path) -> TestClient:
    return make_client(tmp_path)[0]


def test_unknown_tool_is_a_404_with_a_code(tmp_path: Path) -> None:
    response = _client(tmp_path).delete("/api/annotation-tools/nope")
    assert response.status_code == 404
    assert response.json()["code"] == "tool_unknown"


def test_list_tools_has_every_tool_without_secrets(tmp_path: Path) -> None:
    tools = _client(tmp_path).get("/api/annotation-tools").json()
    assert {t["tool"] for t in tools} == set(TOOLS)
    assert all("secret" not in t for t in tools)


def test_saving_a_tool_needs_a_url(tmp_path: Path) -> None:
    response = _client(tmp_path).put("/api/annotation-tools/cvat", json={"url": "", "username": "me"})
    assert response.status_code == 400
    assert response.json()["code"] == "url_required"


def test_forget_tool_answers_removed(tmp_path: Path) -> None:
    assert _client(tmp_path).delete("/api/annotation-tools/fiftyone").json() == {"removed": True}


def test_unconfigured_tool_is_refused(tmp_path: Path) -> None:
    client, state = make_client(tmp_path)
    try:
        annotation_tools.tool_settings(state, "cvat")
    except ApiError as error:
        assert (error.status_code, error.code) == (400, "tool_not_configured")
    else:
        raise AssertionError("an unconfigured tool must be refused")


def test_changing_the_server_without_the_secret_is_refused_with_a_code(tmp_path: Path) -> None:
    """#1660: the saved secret is not reused for another host or for http after https."""
    client = _client(tmp_path)
    first = {"url": "https://cvat.example.org", "username": "me", "secret": "tok"}
    assert client.put("/api/annotation-tools/cvat", json=first).status_code == 200
    response = client.put(
        "/api/annotation-tools/cvat", json={"url": "http://other-host.example:8080", "username": "me"}
    )
    assert response.status_code == 400
    assert response.json()["code"] == "secret_required"
    assert client.get("/api/annotation-tools").json()[0]["url"] != "http://other-host.example:8080"
