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
from activelabel.web.core.body_limit import JSON_MAX_BYTES, MB, BodyLimit, free_bytes, upload_folders

BASE = "http://127.0.0.1:8090"
LIMIT = 1000


async def echo(request: Request) -> JSONResponse:
    """Read the whole body and say its size."""
    return JSONResponse({"size": len(await request.body())})


def gated(tmp_path: Path, json_max_bytes: int = JSON_MAX_BYTES) -> TestClient:
    """A tiny app behind the limit, with all the disk free."""
    app = Starlette(routes=[Route("/up", echo, methods=["POST"])])
    app.add_middleware(BodyLimit, max_bytes=LIMIT, folders=(tmp_path,), json_max_bytes=json_max_bytes)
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


JSON = {"content-type": "application/json"}


def test_a_json_body_has_its_own_smaller_limit(tmp_path: Path) -> None:
    client = gated(tmp_path, json_max_bytes=400)
    assert client.post("/up", content=b"x" * 400, headers=JSON).json() == {"size": 400}
    response = client.post("/up", content=b"x" * 401, headers=JSON)
    assert response.status_code == 413
    assert response.json()["code"] == "request_too_large"
    response = client.post("/up", content=chunks(600), headers=JSON)
    assert response.status_code == 413
    assert response.json()["code"] == "request_too_large"


def test_an_upload_of_files_keeps_the_upload_limit(tmp_path: Path) -> None:
    client = gated(tmp_path, json_max_bytes=400)
    response = client.post("/up", files={"file": ("a.bin", b"x" * 600)})
    assert response.status_code == 200
    assert response.json()["size"] > 600


def test_the_app_refuses_a_huge_json_body_without_reading_it(tmp_path: Path) -> None:
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")), base_url=BASE)
    response = client.post("/api/projects", content=b" " * (JSON_MAX_BYTES + 1), headers=JSON)
    assert response.status_code == 413
    assert response.json()["code"] == "request_too_large"
    assert response.json()["params"] == {"max_mb": JSON_MAX_BYTES // MB}


def test_the_app_refuses_a_huge_chunked_json_body_with_413_not_400(tmp_path: Path) -> None:
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")), base_url=BASE)
    response = client.post("/api/projects", content=chunks(JSON_MAX_BYTES + MB, MB), headers=JSON)
    assert response.status_code == 413
    assert response.json()["code"] == "request_too_large"
    body = b'{"name": "P", "task": "classification", "classes": ["a", "b"]}'
    response = client.post("/api/projects", content=iter([body[:20], body[20:]]), headers=JSON)
    assert response.status_code == 200  # a small chunked body is read whole and given to the route
    assert response.json()["name"] == "P"
