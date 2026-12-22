"""HTML pages of the interface. The data comes from the JSON API (``/api``) via JavaScript."""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.templating import Jinja2Templates
from starlette.exceptions import HTTPException as StarletteHTTPException

from activelabel.i18n import DEFAULT, SUPPORTED, messages, pick_language, translate
from activelabel.web.core.errors import plain_http_error
from activelabel.workspace.projects import ProjectNotFound

WEB_DIR = Path(__file__).parents[1]
STATIC_DIR = WEB_DIR / "static"
LANG_COOKIE = "al-lang"
ONE_YEAR = 365 * 24 * 3600

router = APIRouter()
templates = Jinja2Templates(directory=str(WEB_DIR / "templates"))


def compute_asset_version() -> str:
    """Short hash of the static files, so a changed file always gets a new URL.

    Returns:
        Ten hexadecimal characters.
    """
    digest = hashlib.sha256()
    for path in sorted(STATIC_DIR.rglob("*")):
        if path.is_file():
            digest.update(path.relative_to(STATIC_DIR).as_posix().encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:10]


_VERSION: dict[str, Any] = {"stamp": None, "value": ""}
_VERSION_LOCK = threading.Lock()


def asset_version() -> str:
    """:func:`compute_asset_version`, computed again only when a static file changed.

    The static files are served from disk, so after an update of the code (``git pull``) a running
    server already serves the new ones; their URLs must change too, or browsers keep old copies.

    Returns:
        The version stamp of the static files.
    """
    stamp = tuple(
        (p.as_posix(), p.stat().st_mtime_ns, p.stat().st_size)
        for p in sorted(STATIC_DIR.rglob("*"))
        if p.is_file()
    )
    with _VERSION_LOCK:
        if _VERSION["stamp"] != stamp:
            _VERSION.update(stamp=stamp, value=compute_asset_version())
        return str(_VERSION["value"])


def js_import_map(version: str) -> dict[str, dict[str, str]]:
    """Import map that gives every JavaScript module the version in its address.

    The modules import each other with plain relative paths. A browser going back or forward reuses
    its cached copies of those without asking the server, so after an edit it would keep running the
    old code; with a versioned address a changed module is a different resource.

    Args:
        version: The version stamp of the static files (:func:`asset_version`).

    Returns:
        ``{"imports": {"/static/js/x.js": "/static/js/x.js?v=<version>", ...}}``.
    """
    imports = {}
    for path in sorted(STATIC_DIR.joinpath("js").rglob("*.js")):
        address = f"/static/{path.relative_to(STATIC_DIR).as_posix()}"
        imports[address] = f"{address}?v={version}"
    return {"imports": imports}


def _translate_in(lang: str, key: str, **values: Any) -> str:
    """:func:`~activelabel.i18n.translate` with the language first, so it can be bound with ``partial``.

    Args:
        lang: Language code.
        key: Message key.
        **values: Values for the placeholders of the text.

    Returns:
        The translated text.
    """
    return translate(key, lang, **values)


def _bound_translate(lang: str) -> Callable[..., str]:
    """The ``t(key, **values)`` function the templates call, fixed to one language.

    Args:
        lang: Language code.

    Returns:
        A function that translates a key in that language.
    """
    return partial(_translate_in, lang)


def render(request: Request, template: str, status_code: int = 200, **extra: Any) -> HTMLResponse:
    """Render a template with the language, translations and asset version in its context.

    Args:
        request: The request (language from the query, cookie or header).
        template: Name of the template.
        status_code: HTTP status of the answer.
        **extra: More values for the template context.

    Returns:
        The HTML page.
    """
    settings = getattr(request.app.state, "settings", None)
    default = getattr(settings, "language", DEFAULT)
    query = request.query_params.get("lang")
    lang = pick_language(
        query, request.cookies.get(LANG_COOKIE), request.headers.get("accept-language"), default
    )
    version = asset_version()
    context = {
        "lang": lang,
        "languages": SUPPORTED,
        "t": _bound_translate(lang),
        "messages": messages(lang),
        "asset_version": version,
        "import_map": js_import_map(version),
        "vl": {"lang": lang, "locale": "pt-BR" if lang == "pt" else "en", **extra.pop("vl", {})},
        **extra,
    }
    response = templates.TemplateResponse(request, template, context, status_code=status_code)
    response.headers["Cache-Control"] = "no-store"  # going back must ask the server, not reuse an old page
    if query and query.lower() in SUPPORTED:
        response.set_cookie(LANG_COOKIE, lang, max_age=ONE_YEAR, samesite="lax")
    return response


@router.get("/api/i18n/{lang}")
def interface_texts(lang: Literal["pt", "en"]) -> JSONResponse:
    """The texts of the interface in one language, so the page can change language without reloading.

    The language is remembered (cookie) like a visit with ``?lang=``, so a refresh keeps it.

    Args:
        lang: ``pt`` or ``en`` (anything else is the error ``invalid_request``).

    Returns:
        The map of text key to text.
    """
    response = JSONResponse(messages(lang), headers={"Cache-Control": "no-store"})
    response.set_cookie(LANG_COOKIE, lang, max_age=ONE_YEAR, samesite="lax")
    return response


async def unknown_address(request: Request, exc: Exception) -> Response:
    """Answer a 404 for an address that is not the API's or a static file's with the "page not found" page.

    Args:
        request: The request.
        exc: The HTTP error; anything but a 404 of a page address keeps the JSON answer.

    Returns:
        The page (HTTP 404), or the coded JSON error.
    """
    path = request.url.path
    if (
        isinstance(exc, StarletteHTTPException)
        and exc.status_code == 404
        and not path.startswith(("/api", "/static"))
    ):
        return render(request, "notfound.html", status_code=404)
    assert isinstance(exc, StarletteHTTPException)
    return await plain_http_error(request, exc)


@router.get("/favicon.ico", include_in_schema=False)
def favicon() -> FileResponse:
    """Answer the address browsers ask for by themselves with the icon the pages already carry inline.

    Returns:
        The SVG icon (the file name says ``.ico``, the content type says what it is).
    """
    return FileResponse(STATIC_DIR / "favicon.svg", media_type="image/svg+xml")


@router.get("/", response_class=HTMLResponse)
def projects_page(request: Request) -> HTMLResponse:
    """List of projects.

    Args:
        request: The request.

    Returns:
        The HTML page.
    """
    return render(request, "projects.html")


@router.get("/projects/new", response_class=HTMLResponse)
def new_project_page(request: Request) -> HTMLResponse:
    """Form to create a project.

    Args:
        request: The request.

    Returns:
        The HTML page.
    """
    return render(request, "new_project.html")


@router.get("/projects/import", response_class=HTMLResponse)
def import_project_page(request: Request) -> HTMLResponse:
    """Import a project from CVAT.

    Args:
        request: The request.

    Returns:
        The HTML page.
    """
    return render(request, "import_project.html")


@router.get("/activity", response_class=HTMLResponse)
def activity_page(request: Request) -> HTMLResponse:
    """Activity of the workspace: what runs and waits, and the history of what finished (#1387).

    Args:
        request: The request.

    Returns:
        The HTML page.
    """
    return render(request, "activity.html")


@router.get("/settings", response_class=HTMLResponse)
def settings_page(request: Request) -> HTMLResponse:
    """Settings of the workspace: language and theme, installed parts, diagnostics and integrity (#867).

    Args:
        request: The request.

    Returns:
        The HTML page.
    """
    return render(request, "settings.html")


def _is_gone(request: Request, project_id: int) -> bool:
    """Whether the application knows the projects and this id is not one of them.

    Args:
        request: The request.
        project_id: Id from the address.

    Returns:
        True for a project that does not exist (never for an app without a project store).
    """
    state = getattr(request.app.state, "activelabel", None)
    if state is None:
        return False
    try:
        state.store.get(project_id)
    except ProjectNotFound:
        return True
    return False


@router.get("/projects/{project_id}", response_class=HTMLResponse)
def project_page(request: Request, project_id: str) -> HTMLResponse:
    """Page of one project (images, annotations, curation).

    Args:
        request: The request.
        project_id: Id of the project, as in the address.

    Returns:
        The HTML page; the not-found page (404) when the id is not a number. A number that is no project
        answers 404 too, with the same page: it shows the "project not found" screen with its way out.
    """
    if not (project_id.isascii() and project_id.isdigit()):
        return render(request, "notfound.html", status_code=404)
    number = int(project_id)
    status = 404 if _is_gone(request, number) else 200
    return render(request, "project.html", status_code=status, project_id=number, vl={"projectId": number})


@router.get("/projects/{project_id}/annotate", response_class=HTMLResponse)
def annotator_page(request: Request, project_id: str) -> HTMLResponse:
    """The full-screen annotator of a project (#1419): no sidebar, its own top bar; the queue is in the query.

    Args:
        request: The request (``task`` and ``job`` choose the queue and are read by the page's JavaScript).
        project_id: Id of the project, as in the address.

    Returns:
        The HTML page; the not-found page (404) when the id is not a number or no project has it.
    """
    if not (project_id.isascii() and project_id.isdigit()):
        return render(request, "notfound.html", status_code=404)
    number = int(project_id)
    if _is_gone(request, number):
        return render(request, "notfound.html", status_code=404)
    return render(request, "annotate.html", project_id=number, vl={"projectId": number})
