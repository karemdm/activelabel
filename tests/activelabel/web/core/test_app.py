"""The application factory: routers, static files and the server life cycle."""

from __future__ import annotations

import ast
import importlib
import inspect
import logging
import mimetypes
import pkgutil
import re
import textwrap
from pathlib import Path

from fastapi.testclient import TestClient

from activelabel import web
from activelabel.core.config import Settings
from activelabel.web.core.app import create_app
from activelabel.web.core.state import AppState


def test_create_app_serves_pages_api_and_static_files(tmp_path: Path) -> None:
    app = create_app(Settings(workspace=tmp_path / "ws"))
    with TestClient(app) as client:
        assert client.get("/").status_code == 200
        assert client.get("/api/projects").json() == []
        assert client.get("/static/does-not-exist.js").status_code == 404
    assert app.state.settings.workspace == tmp_path / "ws"


def test_lifespan_recovers_cleans_and_shuts_down(tmp_path: Path) -> None:
    state = AppState(Settings(workspace=tmp_path / "ws"))
    project = state.store.create("Cats", "", "classification", ["cat"])
    staging = state.store.dir(project.id) / "staging"
    old_export = state.settings.workspace / "tmp" / "exports" / "left.zip"
    old_export.parent.mkdir(parents=True)
    old_export.write_bytes(b"zip")
    trash = state.store.root / ".trash-9-abc"
    trash.mkdir()
    calls: list[str] = []
    state.runner.recover = lambda others=None, auto=False: calls.append(f"recover auto={auto}")  # type: ignore[method-assign]
    state.runner.shutdown = lambda: calls.append("runner")  # type: ignore[method-assign]
    state.jobs.shutdown = lambda: calls.append("jobs")  # type: ignore[method-assign]
    with TestClient(create_app(state=state)):
        assert calls == ["recover auto=True"]  # on by default (#3436)
    assert calls == ["recover auto=True", "jobs", "runner"]
    assert not staging.exists() or not any(staging.iterdir())
    assert not old_export.exists()
    assert not trash.exists()


def test_scripts_are_served_as_javascript_on_every_system(tmp_path: Path) -> None:
    """A module script served as ``text/plain`` (a Windows registry default) is refused by the browser."""
    assert mimetypes.guess_type("main.js")[0] == "text/javascript"
    with TestClient(create_app(Settings(workspace=tmp_path / "ws"))) as client:
        response = client.get("/static/js/main.js")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/javascript")


def test_static_files_are_revalidated_by_the_browser(tmp_path: Path) -> None:
    """Imported files carry no version in their address: ``no-cache`` plus the ETag keeps them current."""
    with TestClient(create_app(Settings(workspace=tmp_path / "ws"))) as client:
        first = client.get("/static/app.css")
        again = client.get("/static/app.css", headers={"If-None-Match": first.headers["etag"]})
    assert first.headers["cache-control"] == "no-cache"
    assert again.status_code == 304
    assert again.headers["cache-control"] == "no-cache"


def test_the_modules_come_from_a_versioned_address_kept_for_a_year(tmp_path: Path) -> None:
    """The page loads main.js under ``/static/v/<version>/`` and its relative imports inherit the version, so
    an update changes every module's address; the file served is the current one (#2102)."""
    with TestClient(create_app(Settings(workspace=tmp_path / "ws"))) as client:
        html = client.get("/").text
        entry = re.search(r'src="(/static/v/[0-9a-f]{10}/js/)main\.js"', html)
        assert entry is not None
        lines = client.get("/static/js/main.js").text.splitlines()
        imported = next(line.split("'")[1] for line in lines if "from './" in line).removeprefix("./")
        responses = [client.get(f"{entry.group(1)}main.js"), client.get(f"{entry.group(1)}{imported}")]
        plain = [client.get("/static/js/main.js"), client.get(f"/static/js/{imported}")]
        missing = client.get("/static/v/0123456789").status_code
    assert [r.status_code for r in responses] == [200, 200] and missing == 404
    assert [r.text for r in responses] == [r.text for r in plain]
    assert all(r.headers["cache-control"] == "public, max-age=31536000, immutable" for r in responses)
    assert all(r.headers["content-type"].startswith("text/javascript") for r in responses)
    assert all(r.headers["cache-control"] == "no-cache" for r in plain)


def test_the_server_log_is_open_while_the_server_runs(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    with TestClient(create_app(Settings(workspace=workspace))):
        logging.getLogger("activelabel.web").warning("while running")
    logging.getLogger("activelabel.web").warning("after stopping")
    text = (workspace / "logs" / "activelabel.log").read_text(encoding="utf-8")
    assert "while running" in text and "after stopping" not in text


# Calls that change saved data or start work: a GET or HEAD route must never make one itself (#903). The
# guard skips the Origin check for GET and HEAD, so a page of another site could trigger any of them.
# (``append`` is left out: every list has one.)
CHANGING_CALLS = frozenset(
    {
        "cancel", "cancel_preannotation", "clear", "close", "close_stale", "create", "delete",
        "enqueue", "enqueue_export", "enqueue_preannotation", "forget", "mkdir", "purge_trash", "rename",
        "rmtree", "save", "save_annotations", "save_settings", "submit", "unlink", "update", "write_bytes",
        "write_json", "write_text",
    }
)  # fmt: skip
CHANGING_STATUS = frozenset({201, 202, 204})
GET_EXCEPTIONS: frozenset[str] = frozenset()  # "METHOD path": none, and it should stay so


def _read_routes() -> list[tuple[str, object]]:
    """Every GET or HEAD route of the routers of ``activelabel.web``, as ``("GET /path", route)``."""
    found = []
    for info in pkgutil.walk_packages(web.__path__, prefix="activelabel.web."):
        if info.ispkg or "static" in info.name:
            continue
        router = getattr(importlib.import_module(info.name), "router", None)
        for route in getattr(router, "routes", ()):
            for method in sorted((getattr(route, "methods", None) or set()) & {"GET", "HEAD"}):
                found.append((f"{method} {route.path}", route))
    return found


def _called_names(endpoint) -> set[str]:
    """Names of the functions and methods the body of an endpoint calls (``a.b.save()`` gives ``save``)."""
    tree = ast.parse(textwrap.dedent(inspect.getsource(endpoint)))
    calls = (node.func for node in ast.walk(tree) if isinstance(node, ast.Call))
    return {f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", "") for f in calls}


def test_no_get_or_head_route_declares_a_side_effect() -> None:
    routes = _read_routes()
    assert len(routes) > 50  # the walk found the routers
    offenders = {}
    for name, route in routes:
        changes = _called_names(route.endpoint) & CHANGING_CALLS
        if getattr(route, "status_code", None) in CHANGING_STATUS:
            changes.add(f"status {route.status_code}")
        if changes and name not in GET_EXCEPTIONS:
            offenders[name] = sorted(changes)
    assert offenders == {}
