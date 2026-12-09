"""The request body limit and the free-space check (#903)."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from activelabel.core.config import Settings
from activelabel.web.core import body_limit
from activelabel.web.core.app import create_app
from activelabel.web.core.body_limit import MB, BodyLimit, free_bytes, upload_folders

BASE = "http://127.0.0.1:8090"
LIMIT = 1000


async def echo(request: Request) -> JSONResponse:
    """Read the whole body and say its size."""
    return JSONResponse({"size": len(await request.body())})


def gated(tmp_path: Path) -> TestClient:
    """A tiny app behind the limit, with all the disk free."""
    app = Starlette(routes=[Route("/up", echo, methods=["POST"])])
    app.add_middleware(BodyLimit, max_bytes=LIMIT, folders=(tmp_path,))
    return TestClient(app, base_url=BASE)


def chunks(total: int, size: int = 100):
    """A body without Content-Length (sent chunked)."""
    for _ in range(total // size):
        yield b"x" * size


def test_a_body_up_to_the_limit_passes(tmp_path: Path) -> None:
    response = gated(tmp_path).post("/up", content=b"x" * LIMIT)
    assert response.status_code == 200
    assert response.json() == {"size": LIMIT}


def test_a_body_above_the_limit_gets_a_coded_413(tmp_path: Path) -> None:
    response = gated(tmp_path).post("/up", content=b"x" * (LIMIT + 1))
    assert response.status_code == 413
    assert response.json()["code"] == "body_too_large"
    assert response.json()["params"] == {"max_mb": LIMIT // MB}


def test_a_chunked_body_is_stopped_when_it_goes_past_the_limit(tmp_path: Path) -> None:
    client = gated(tmp_path)
    assert client.post("/up", content=chunks(LIMIT)).json() == {"size": LIMIT}
    response = client.post("/up", content=chunks(LIMIT + 200))
    assert response.status_code == 413
    assert response.json()["code"] == "body_too_large"


def test_a_body_larger_than_the_free_disk_gets_a_coded_507(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(body_limit, "free_bytes", lambda folder: body_limit.DISK_RESERVE_BYTES + 300)
    client = gated(tmp_path)
    assert client.post("/up", content=b"x" * 300).status_code == 200
    response = client.post("/up", content=b"x" * 301)
    assert response.status_code == 507
    assert response.json()["code"] == "not_enough_disk"
    assert set(response.json()["params"]) == {"needed_mb", "free_mb"}


def test_free_bytes_of_a_folder_not_made_yet_measures_its_parent(tmp_path: Path) -> None:
    assert free_bytes(tmp_path / "not" / "yet") > 0
    assert upload_folders(tmp_path)[0] == tmp_path


def test_requests_without_a_body_pass_even_with_a_full_disk(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(body_limit, "free_bytes", lambda folder: 0)
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")), base_url=BASE)
    assert client.get("/api/projects").status_code == 200


def test_the_app_refuses_an_upload_above_its_setting(tmp_path: Path) -> None:
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws", max_upload_mb=1)), base_url=BASE)
    response = client.post(
        "/api/projects", content=b"x" * (MB + 1), headers={"content-type": "application/json"}
    )
    assert response.status_code == 413
    assert response.json()["code"] == "body_too_large"
    assert response.json()["params"] == {"max_mb": 1}
