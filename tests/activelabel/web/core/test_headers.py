"""Tests of the security headers (``activelabel.web.core.headers``, #1659, #2102)."""

import re
from pathlib import Path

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
    policy = dict(part.split(" ", 1) for part in headers["content-security-policy"].split("; "))
    assert policy == {
        "default-src": "'self'",
        "img-src": "'self' data: blob:",
        "style-src": "'self'",
        "script-src": "'self'",
        "frame-ancestors": "'none'",
        "base-uri": "'none'",
        "form-action": "'self'",
    }
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["referrer-policy"] == "same-origin"


def test_a_refused_request_carries_them_too(client):
    response = client.get("/api/projects", headers={"Host": "evil.example"})
    assert response.status_code >= 400
    assert response.headers["x-frame-options"] == "DENY"


TEMPLATES = Path(__file__).resolve().parents[4] / "src" / "activelabel" / "web" / "templates"
#: What the policy refuses in a page: a script without ``src`` that the browser runs (a JSON block is data),
#: an event attribute (``onclick=``...) and a style attribute.
INLINE_SCRIPT = re.compile(r"<script(?![^>]*\bsrc=)(?![^>]*type=\"application/json\")[^>]*>", re.I)
EVENT_ATTRIBUTE = re.compile(r"<[a-z][^>]*\son[a-z]+\s*=", re.I)
STYLE_ATTRIBUTE = re.compile(r"<[a-z][^>]*\sstyle\s*=", re.I)


def inline_code(html: str) -> list[str]:
    """What a page has that a strict Content-Security-Policy would refuse to run or apply."""
    return [
        m.group(0) for rule in (INLINE_SCRIPT, EVENT_ATTRIBUTE, STYLE_ATTRIBUTE) for m in rule.finditer(html)
    ]


def test_the_rules_see_inline_code() -> None:
    assert inline_code("<script>alert(1)</script>") == ["<script>"]
    assert inline_code('<a href="?lang=en" onclick="x()">EN</a>') != []
    assert inline_code('<p style="color:red">') != []
    assert (
        inline_code('<script src="/static/js/a.js"></script><script type="application/json">{}</script>')
        == []
    )


@pytest.mark.parametrize(
    "path", ["/", "/projects/new", "/projects/import", "/activity", "/settings", "/nope"]
)
def test_the_pages_have_no_inline_script_or_handler(client, path):
    html = client.get(path).text
    assert "<script" in html and inline_code(html) == []


@pytest.mark.parametrize("template", sorted(p.name for p in TEMPLATES.glob("*.html")))
def test_no_template_has_inline_script_or_handler(template):
    assert inline_code((TEMPLATES / template).read_text(encoding="utf-8")) == []
