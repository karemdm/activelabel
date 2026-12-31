"""HTML pages of the interface. The data comes from the JSON API (``/api``) via JavaScript."""

from __future__ import annotations

import hashlib
import os
import threading
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.templating import Jinja2Templates
from jinja2.utils import htmlsafe_json_dumps
from markupsafe import Markup
from starlette.exceptions import HTTPException as StarletteHTTPException

from activelabel.i18n import DEFAULT, SUPPORTED, messages, pick_language, translate
from activelabel.web.core.errors import plain_http_error
from activelabel.web.core.module_graph import PAGE_MODULES, ImportMemo, page_modules, step_modules
from activelabel.workspace.projects import ProjectNotFound

WEB_DIR = Path(__file__).parents[1]
STATIC_DIR = WEB_DIR / "static"
LANG_COOKIE = "al-lang"
ONE_YEAR = 365 * 24 * 3600
#: Where the modules of a page are served with the version of the static files in the path (``app.py``).
VERSIONED_PREFIX = "/static/v"
#: Cache header of an address that carries the version of its content: the browser never asks again.
CACHE_FOREVER = "public, max-age=31536000, immutable"
WATCH_ENV = "ACTIVELABEL_WATCH_STATIC"  # 1 while editing the static files: a change is noticed per request

router = APIRouter()
templates = Jinja2Templates(directory=str(WEB_DIR / "templates"))
templates.env.auto_reload = os.environ.get(WATCH_ENV) == "1"  # else every page would stat each template


def compute_asset_version(files: list[Path] | None = None) -> str:
    """Short hash of the static files, so a changed file always gets a new URL.

    Args:
        files: The static files, sorted (as :func:`_static_stamp` lists them); None walks the folder.

    Returns:
        Ten hexadecimal characters.
    """
    if files is None:
        files = [path for path in sorted(STATIC_DIR.rglob("*")) if path.is_file()]
    digest = hashlib.sha256()
    for path in files:
        digest.update(path.relative_to(STATIC_DIR).as_posix().encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()[:10]


_VERSION: dict[str, Any] = {"stamp": None, "value": ""}
_VERSION_LOCK = threading.Lock()


def _static_stamp() -> tuple[tuple[str, int, int], ...]:
    """Name, modification time and size of every static file (one ``stat`` each: about a second on Windows).

    Returns:
        The stamp that changes when a static file is added, removed or edited.
    """
    stamp = []
    for path in sorted(STATIC_DIR.rglob("*")):
        if path.is_file():
            info = path.stat()
            stamp.append((path.as_posix(), info.st_mtime_ns, info.st_size))
    return tuple(stamp)


def asset_version() -> str:
    """:func:`compute_asset_version`, computed once (at start-up) and then reused by every page.

    The static files only change with an update of the code, which restarts the server, so walking the
    ~900 files on every request (1.4 to 2.2 s per page) is not needed. While editing the static files,
    ``ACTIVELABEL_WATCH_STATIC=1`` makes each call compare the stamp of the files again.

    Returns:
        The version stamp of the static files.
    """
    watch = os.environ.get(WATCH_ENV) == "1"
    with _VERSION_LOCK:
        if watch or _VERSION["stamp"] is None:
            stamp = _static_stamp()
            if _VERSION["stamp"] != stamp:
                files = [Path(name) for name, _, _ in stamp]  # the same walk: the folder is not listed twice
                _VERSION.update(stamp=stamp, value=compute_asset_version(files), modules_version=None)
        return str(_VERSION["value"])


def _import_memo(version: str) -> ImportMemo:
    """The static imports already read for one version of the static files, shared by every page and step.

    Args:
        version: The version stamp of the static files (:func:`asset_version`).

    Returns:
        The memo (a new one when the version changed).
    """
    if _VERSION.get("graph_version") != version:
        _VERSION.update(graph_version=version, graph={})
    memo: ImportMemo = _VERSION["graph"]
    return memo


def js_modules(version: str, template: str) -> list[str]:
    """The versioned address of each JavaScript module one page needs, for its ``modulepreload`` links.

    The page loads ``main.js`` from ``/static/v/<version>/js/`` (:data:`VERSIONED_PREFIX`) and the modules
    import each other by relative paths, so each one is asked for under the same version: after an edit every
    address changes at once, and a browser going back or forward (which reuses its cached copies without
    asking) never mixes old and new modules. This replaces an inline import map, which the
    Content-Security-Policy would refuse (#2102). Only the shell and the page's own module graph are listed
    (:func:`~activelabel.web.core.module_graph.page_modules`): the modules of the other pages are not fetched.

    Args:
        version: The version stamp of the static files (:func:`asset_version`).
        template: The template name of the page (``project.html``...).

    Returns:
        ``["/static/v/<version>/js/main.js", ...]``, sorted.
    """
    modules = page_modules(STATIC_DIR / "js", template, _import_memo(version))
    return [f"{VERSIONED_PREFIX}/{version}/js/{m}" for m in modules]


def cached_js_modules(version: str, template: str) -> list[str]:
    """:func:`js_modules`, listed once per version and page (the import graph is not read again per request).

    Args:
        version: The version stamp of the static files (:func:`asset_version`).
        template: The template name of the page.

    Returns:
        The versioned addresses of the modules.
    """
    with _VERSION_LOCK:
        if _VERSION.get("modules_version") != version:
            _VERSION.update(modules_version=version, modules={})
        per_page: dict[str, list[str]] = _VERSION["modules"]
        if template not in per_page:
            per_page[template] = js_modules(version, template)
        return list(per_page[template])


def cached_step_modules(version: str) -> dict[str, list[str]]:
    """The modules of each step of the project page, listed once per version.

    See :func:`~activelabel.web.core.module_graph.step_modules`. The paths are relative to ``static/js``:
    the page resolves them against the address of its own modules, which carries the version (#2463).

    Args:
        version: The version stamp of the static files (:func:`asset_version`).

    Returns:
        For each step, the modules it adds to what the project page preloads.
    """
    with _VERSION_LOCK:
        cached = _VERSION.get("steps")
        if cached is None or cached[0] != version:
            cached = (version, step_modules(STATIC_DIR / "js", _import_memo(version)))
            _VERSION["steps"] = cached
        return cached[1]


def messages_url(version: str, lang: str) -> str:
    """The address of the texts of one language; it has the version, so the browser keeps the answer (#2655).

    Args:
        version: The version stamp of the static files (:func:`asset_version`).
        lang: Language code.

    Returns:
        ``/api/i18n/<lang>/<version>``.
    """
    return f"/api/i18n/{lang}/{version}"


def boot_json(version: str, lang: str, vl: dict[str, Any]) -> Markup:
    """The data block of a page (``{"messages_url": ..., "vl": ...}``), safe inside a ``<script>`` tag.

    The texts are not in the page: they come from ``messages_url`` (about 330 KB, cached by version).

    Args:
        version: The version stamp of the static files (:func:`asset_version`).
        lang: Language code.
        vl: The small per-page values.

    Returns:
        The JSON text, marked safe so the template does not escape it again.
    """
    return Markup(htmlsafe_json_dumps({"messages_url": messages_url(version, lang), "vl": vl}))


def warm_up() -> None:
    """Compute what every page needs (version, modules, texts) so the first request is not slow."""
    version = asset_version()
    for template in (*PAGE_MODULES, "notfound.html"):
        cached_js_modules(version, template)
    cached_step_modules(version)
    for name in templates.env.list_templates(extensions=["html"]):
        templates.get_template(name)  # compiled now, not by the first person who opens the page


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
    vl = {"lang": lang, "locale": "pt-BR" if lang == "pt" else "en", **extra.pop("vl", {})}
    context = {
        "lang": lang,
        "languages": SUPPORTED,
        "t": _bound_translate(lang),
        "asset_version": version,
        "boot_json": boot_json(version, lang, vl),
        "messages_url": messages_url(version, lang),
        "modules": cached_js_modules(version, template),
        "entry": f"{VERSIONED_PREFIX}/{version}/js/main.js",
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


@router.get("/api/i18n/{lang}/{version}")
def versioned_interface_texts(lang: Literal["pt", "en"], version: str) -> JSONResponse:
    """The texts of one language under an address with the version of the static files, kept a year (#2655).

    The pages load their texts from here, so they are downloaded once per version. Unlike
    :func:`interface_texts` it does not set the language cookie. An address with another version (a page
    opened before an update) gets the current texts, but is not kept.

    Args:
        lang: ``pt`` or ``en`` (anything else is the error ``invalid_request``).
        version: The version stamp the page was rendered with.

    Returns:
        The map of text key to text.
    """
    current = version == asset_version()
    return JSONResponse(messages(lang), headers={"Cache-Control": CACHE_FOREVER if current else "no-store"})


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


@router.get("/projects", include_in_schema=False)
def projects_address(request: Request) -> RedirectResponse:
    """Take the address of the list, which the breadcrumb names "Projects", to the list (#3699).

    Args:
        request: The request (a query such as ``?q=`` goes with it).

    Returns:
        A redirect to ``/``.
    """
    return RedirectResponse(str(request.url.replace(path="/")), status_code=307)


@router.get("/projects/new", response_class=HTMLResponse)
def new_project_page(request: Request) -> HTMLResponse:
    """The list of projects with the New project dialog open over it (#4063).

    Args:
        request: The request.

    Returns:
        The HTML page.
    """
    return render(request, "projects.html")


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
    gone = _is_gone(request, number)
    status = 404 if gone else 200
    # each step preloads its own modules when it is first needed (#2463); none for a missing project
    vl = {"projectId": number, "stepModules": cached_step_modules(asset_version()), "gone": gone}
    return render(request, "project.html", status_code=status, project_id=number, vl=vl)


@router.get("/projects/{project_id}/annotate", response_class=HTMLResponse)
def annotator_page(request: Request, project_id: str) -> HTMLResponse:
    """The annotator of a project inside the app shell, as in Continuous Learning (#1669).

    The queue is in the query.

    Args:
        request: The request (``task`` and ``job`` choose the queue and are read by the page's JavaScript).
        project_id: Id of the project, as in the address.

    Returns:
        The HTML page; the not-found page (404) when the id is not a number. A number that is no project
        answers 404 with the project page, which shows "Project not found" as the project's own address does.
    """
    if not (project_id.isascii() and project_id.isdigit()):
        return render(request, "notfound.html", status_code=404)
    number = int(project_id)
    if _is_gone(request, number):
        return project_page(request, project_id)
    return render(request, "annotate.html", project_id=number, vl={"projectId": number})
