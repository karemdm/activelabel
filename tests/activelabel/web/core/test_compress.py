"""Tests of the compression and of the cache headers of the static files (#2109)."""

import re

import pytest
from fastapi.testclient import TestClient

from activelabel.core.config import Settings
from activelabel.web.core.app import CACHE_FOREVER, create_app
from activelabel.web.core.compress import compressible
from activelabel.web.core.state import AppState

JSON = {"accept": "application/json"}
HTML = {"accept": "text/html,application/xhtml+xml"}


@pytest.fixture
def client(tmp_path):
    return TestClient(
        create_app(state=AppState(Settings(workspace=tmp_path / "ws"))), base_url="http://127.0.0.1"
    )


def scope(path, accept="*/*"):
    return {"type": "http", "path": path, "headers": [(b"accept", accept.encode())]}


@pytest.mark.parametrize(
    ("path", "accept", "expected"),
    [
        ("/static/js/main.js", "*/*", True),
        ("/static/app.css", "*/*", True),
        ("/static/logo.png", "*/*", False),
        ("/api/projects", "application/json", True),
        ("/api/projects/1/images/2/thumb", "image/avif,image/webp,*/*", False),
        ("/api/projects/1/export/download", "*/*", False),
        ("/", "text/html,*/*", True),
        ("/projects/1", "*/*", False),
    ],
)
def test_what_is_worth_compressing(path, accept, expected):
    assert compressible(scope(path, accept)) is expected


def test_the_pages_the_scripts_and_the_json_travel_as_gzip(client):
    page = client.get("/", headers=HTML)
    assert page.headers["content-encoding"] == "gzip" and "Accept-Encoding" in page.headers["vary"]
    assert "ActiveLabel" in page.text  # the client decodes it
    entry = re.search(r'src="(/static/v/[0-9a-f]{10}/js/main\.js)"', page.text).group(1)
    script = client.get(entry)
    assert script.status_code == 200 and script.headers["content-encoding"] == "gzip"
    big = client.get("/api/i18n/pt", headers=JSON)
    assert big.headers["content-encoding"] == "gzip" and big.json()["app.name"] == "ActiveLabel"


def test_a_client_without_gzip_and_a_small_answer_get_the_bytes_as_they_are(client):
    plain = client.get("/", headers={**HTML, "accept-encoding": "identity"})
    assert "content-encoding" not in plain.headers
    small = client.get("/api/projects", headers=JSON)
    assert "content-encoding" not in small.headers and small.json() == []


def test_a_versioned_address_is_cached_for_a_year_and_a_plain_one_is_revalidated(client):
    versioned = client.get("/static/app.css?v=0123456789")
    assert versioned.headers["cache-control"] == CACHE_FOREVER
    plain = client.get("/static/app.css")
    assert plain.headers["cache-control"] == "no-cache"
    assert client.get("/static/app.css?other=v").headers["cache-control"] == "no-cache"
    again = client.get("/static/app.css?v=0123456789", headers={"If-None-Match": versioned.headers["etag"]})
    assert again.status_code == 304 and again.headers["cache-control"] == CACHE_FOREVER


def test_the_modules_of_the_page_are_cached_for_a_year_and_compressed(client):
    entry = re.search(
        r'src="(/static/v/[0-9a-f]{10}/js/main\.js)"', client.get("/", headers=HTML).text
    ).group(1)
    script = client.get(entry)
    assert script.headers["cache-control"] == CACHE_FOREVER and script.headers["content-encoding"] == "gzip"


def test_the_page_itself_is_never_cached(client):
    assert client.get("/", headers=HTML).headers["cache-control"] == "no-store"
