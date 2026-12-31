from __future__ import annotations

import json
import re
from dataclasses import asdict
from html.parser import HTMLParser
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from frontend import css_source, js_source

from activelabel.annotations.models import PROBLEMS
from activelabel.core.config import Settings
from activelabel.i18n import messages
from activelabel.images.curation_record import Thresholds
from activelabel.web.core import pages
from activelabel.web.core.app import create_app
from activelabel.web.core.module_graph import page_modules

WEB = Path(pages.__file__).parents[1]
ISSUES = ["blurry", "dark", "bright", "low_contrast", "small", "odd_aspect", "grayscale", "near_duplicate"]
TASKS = ["classification", "detection", "segmentation", "keypoints"]


def make_client(language: str | None = None) -> TestClient:
    app = FastAPI()
    if language:
        app.state.settings = SimpleNamespace(language=language)
    app.include_router(pages.router)
    app.mount("/static", StaticFiles(directory=str(pages.STATIC_DIR)), name="static")
    return TestClient(app)


@pytest.fixture()
def client() -> TestClient:
    return make_client()


@pytest.mark.parametrize(
    "path", ["/", "/projects/new", "/projects/import", "/projects/7", "/settings", "/activity"]
)
@pytest.mark.parametrize("lang", ["en", "pt"])
def test_pages_render_in_both_languages(client, path, lang):
    response = client.get(path, params={"lang": lang})
    assert response.status_code == 200
    assert f'<html lang="{lang}">' in response.text
    assert pages.translate("nav.projects", lang) in response.text
    data = re.search(r'<script type="application/json" id="al-boot">(.*?)</script>', response.text, re.S)
    boot = json.loads(data.group(1))
    assert "messages" not in boot and len(response.text) < 60_000  # the texts are a file of their own (#2655)
    assert boot["vl"]["lang"] == lang
    address = f"/api/i18n/{lang}/{pages.asset_version()}"
    assert boot["messages_url"] == address
    assert f'<link rel="preload" href="{address}" as="fetch" crossorigin="anonymous">' in response.text
    texts = client.get(address)
    assert texts.json() == messages(lang)
    assert texts.headers["cache-control"] == pages.CACHE_FOREVER
    assert "set-cookie" not in texts.headers


def test_the_projects_address_leads_to_the_list(client):
    """The breadcrumb says "Projects" but ``/projects`` answered 404 (#3699)."""
    response = client.get("/projects", params={"lang": "en"}, follow_redirects=False)
    assert response.status_code == 307
    assert response.headers["location"].endswith("/?lang=en")
    assert client.get("/projects", follow_redirects=True).status_code == 200


def test_favicon_address_answers_with_the_icon_of_the_pages(client):
    """#1630: the address browsers ask for by themselves is not a 404 (and so not a console error)."""
    response = client.get("/favicon.ico")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/svg+xml")
    assert response.content.startswith(b"<svg")


def test_import_page_and_entry_point(client):
    html = client.get("/projects/import", params={"lang": "en"}).text
    assert 'data-page="import"' in html and 'id="import-root"' in html
    # the entry is the Import a project dialog of the projects page, built in JavaScript (#4061)
    dialog = (pages.STATIC_DIR / "js" / "pages" / "package_import.js").read_text(encoding="utf-8")
    assert "href: '/projects/import'" in dialog
    assert "headButtons()" in (pages.STATIC_DIR / "js" / "pages" / "projects.js").read_text(encoding="utf-8")


def test_settings_page_and_its_sidebar_link(client):
    """#867: the settings page has its root, and the sidebar leads to it (current on its page only)."""
    html = client.get("/settings", params={"lang": "pt"}).text
    assert 'data-page="settings"' in html and 'id="settings-root"' in html
    assert "<h1>Configurações do app</h1>" in html  # as in Continuous Learning (#4056)
    side = html[html.index('<aside class="sidebar"') : html.index("</aside>")]
    assert '<a class="side-link" href="/settings" aria-current="page">' in side
    home = client.get("/").text
    assert '<a class="side-link" href="/settings">' in home


def test_project_page_knows_its_id(client):
    html = client.get("/projects/42").text
    assert 'data-project-id="42"' in html
    assert '"projectId": 42' in html or '"projectId":42' in html


def test_annotator_page_sits_in_the_app_shell(client):
    """#1669: the annotator knows its project and starts from main.js inside the app shell, as in CL."""
    response = client.get("/projects/42/annotate", params={"lang": "pt", "task": "2", "job": "3"})
    assert response.status_code == 200
    html = response.text
    assert 'data-page="annotate"' in html and 'data-project-id="42"' in html
    assert '<aside class="sidebar"' in html and 'class="topbar"' in html and 'id="crumbs"' in html
    assert f'<script type="module" src="/static/v/{pages.asset_version()}/js/main.js">' in html
    assert "/static/css/annotator.css?v=" in html
    assert client.get("/projects/x1/annotate").status_code == 404


@pytest.mark.parametrize("path", ["/projects/abc", "/projects/1x", "/projects/-1", "/projects/%C2%B2"])
def test_non_numeric_project_is_a_friendly_404(client, path):
    response = client.get(path, params={"lang": "pt"})
    assert response.status_code == 404
    assert "Página não encontrada" in response.text


def test_asset_version_in_urls(client):
    html = client.get("/").text
    version = pages.asset_version()
    assert f"/static/app.css?v={version}" in html
    assert f'<script type="module" src="/static/v/{version}/js/main.js">' in html
    assert re.fullmatch(r"[0-9a-f]{10}", version)
    assert pages.compute_asset_version() == version
    assert client.get("/static/js/main.js").status_code == 200


def test_pages_are_not_reused_when_going_back(client):
    """Going back must ask the server again, or the old page and its old modules come from the cache."""
    assert client.get("/").headers["cache-control"] == "no-store"


def test_every_module_has_the_version_in_its_path(client):
    """Going back reuses imported modules without asking: their address must change with the code (#2102).

    The page loads main.js under /static/v/<version>/ and the modules import each other by relative paths,
    so every module is asked for (and preloaded) under the same version, without an inline import map.
    """
    html = client.get("/").text
    version = pages.asset_version()
    preloaded = set(re.findall(r'<link rel="modulepreload" href="([^"]+)">', html))
    expected = {f"/static/v/{version}/js/{m}" for m in page_modules(pages.STATIC_DIR / "js", "projects.html")}
    assert preloaded == expected
    assert all((pages.STATIC_DIR / "js" / a.split("/js/", 1)[1]).is_file() for a in preloaded)
    assert 'type="importmap"' not in html


def test_a_page_preloads_only_its_own_modules(client):
    """The list of projects does not fetch the steps of the project page; the project page preloads its
    frame only and names each step's modules, which it preloads when the step is first needed (#2463)."""
    version = pages.asset_version()
    explore = f"/static/v/{version}/js/cv/explore/explore.js"
    main = f"/static/v/{version}/js/main.js"
    frame = f"/static/v/{version}/js/cv/project/lazy_steps.js"
    preload = re.compile(r'<link rel="modulepreload" href="([^"]+)">')
    projects = set(preload.findall(client.get("/").text))
    html = client.get("/projects/7").text
    project = set(preload.findall(html))
    assert main in projects and explore not in projects
    assert main in project and frame in project and explore not in project
    assert len(projects) < len(project)
    block = re.search(r'<script type="application/json" id="al-boot">(.*?)</script>', html, re.S)
    boot = json.loads(block.group(1))
    steps = boot["vl"]["stepModules"]
    assert "explore" not in steps, "the map is a part of Curation (#3973)"
    assert "cv/explore/explore.js" in steps["curation"]
    assert not any(f"/static/v/{version}/js/{m}" in project for modules in steps.values() for m in modules)


def test_js_modules_lists_the_versioned_modules_of_the_page(tmp_path, monkeypatch):
    (tmp_path / "js" / "shell").mkdir(parents=True)
    (tmp_path / "js" / "pages").mkdir(parents=True)
    (tmp_path / "js" / "main.js").write_text("import { a } from './shell/b.js';\n", encoding="utf-8")
    (tmp_path / "js" / "shell" / "b.js").write_text("export const a = 1;\n", encoding="utf-8")
    (tmp_path / "js" / "pages" / "settings.js").write_text("export const s = 1;\n", encoding="utf-8")
    (tmp_path / "app.css").write_text("x", encoding="utf-8")
    monkeypatch.setattr(pages, "STATIC_DIR", tmp_path)
    shell = ["/static/v/abc/js/main.js", "/static/v/abc/js/shell/b.js"]
    assert pages.js_modules("abc", "notfound.html") == shell
    assert "/static/v/abc/js/pages/settings.js" in pages.js_modules("abc", "settings.html")


def test_asset_version_is_computed_once(tmp_path, monkeypatch):
    """The ~900 static files are not walked again for every page (#2140): one version for the whole run."""
    (tmp_path / "app.js").write_text("one", encoding="utf-8")
    monkeypatch.setattr(pages, "STATIC_DIR", tmp_path)
    monkeypatch.setattr(pages, "_VERSION", {"stamp": None, "value": ""})
    monkeypatch.delenv(pages.WATCH_ENV, raising=False)
    first = pages.asset_version()
    walks = []
    monkeypatch.setattr(pages, "_static_stamp", lambda: walks.append(1))
    (tmp_path / "app.js").write_text("two!", encoding="utf-8")
    assert pages.asset_version() == first
    assert walks == []


def test_asset_version_follows_changed_files_when_watching(tmp_path, monkeypatch):
    """While editing the static files, a change gives new URLs so browsers fetch the new files."""
    (tmp_path / "app.js").write_text("one", encoding="utf-8")
    monkeypatch.setattr(pages, "STATIC_DIR", tmp_path)
    monkeypatch.setattr(pages, "_VERSION", {"stamp": None, "value": ""})
    monkeypatch.setenv(pages.WATCH_ENV, "1")
    first = pages.asset_version()
    assert pages.asset_version() == first
    (tmp_path / "app.js").write_text("two!", encoding="utf-8")
    assert pages.asset_version() != first


def test_modules_and_texts_are_built_once(monkeypatch):
    """Pages reuse the list of modules (per version) and the serialized texts (per language)."""
    monkeypatch.setattr(pages, "_VERSION", {"stamp": None, "value": ""})
    pages.warm_up()
    version = pages.asset_version()
    built = []
    monkeypatch.setattr(pages, "js_modules", lambda v, t: built.append(v) or [])
    first = pages.cached_js_modules(version, "project.html")
    assert first == pages.cached_js_modules(version, "project.html") != []
    assert built == []
    boot = json.loads(pages.boot_json("abc", "en", {"projectId": 3}))
    assert boot == {"messages_url": "/api/i18n/en/abc", "vl": {"projectId": 3}}


def test_texts_of_another_version_are_current_but_not_kept(client):
    """A page opened before an update still gets texts, which the browser does not keep."""
    answer = client.get("/api/i18n/pt/not-the-version")
    assert answer.json() == messages("pt")
    assert answer.headers["cache-control"] == "no-store"
    assert client.get("/api/i18n/fr/x").status_code in (400, 422)


def test_language_cookie_and_default(client):
    first = client.get("/", params={"lang": "pt"})
    assert "al-lang=pt" in first.headers["set-cookie"]
    assert '<html lang="pt">' in client.get("/").text  # remembered by the cookie
    assert '<html lang="en">' in client.get("/", params={"lang": "en"}).text

    configured = make_client("pt")
    assert '<html lang="pt">' in configured.get("/").text
    assert "set-cookie" not in configured.get("/").headers


def test_language_switch_links(client):
    html = client.get("/").text
    assert 'href="?lang=en"' in html and 'href="?lang=pt"' in html
    # PT before EN, as in Settings (#4053)
    assert html.index('href="?lang=pt"') < html.index('href="?lang=en"')
    assert 'id="theme-toggle"' in html


def test_every_page_has_the_sidebar_and_the_breadcrumb(client):
    """#860: the sidebar leads to the projects (current on their page) and the top bar has the breadcrumb."""
    home = client.get("/").text
    assert '<aside class="sidebar" id="sidebar">' in home
    assert re.search(r'<a class="side-link" href="/" aria-current="page" data-nav="overview">', home)
    assert '<nav class="crumbs" id="crumbs"' in home
    new = client.get("/projects/new").text  # the list, with the New project dialog over it (#4063)
    assert '<aside class="sidebar" id="sidebar">' in new
    assert re.search(r'<a class="side-link" href="/" aria-current="page"', new)


def test_the_activity_indicator_is_in_the_top_bar_and_the_sidebar_holds_the_steps(client):
    """#1389: the indicator (same id, Alt+Q) is a button of the top bar, no longer a row of the sidebar, whose
    Activity link has no count (#2570); the project steps go in its slot and the menu button opens it as a
    drawer."""
    home = client.get("/").text
    side = home[home.index('<aside class="sidebar"') : home.index("</aside>")]
    assert 'id="queue-toggle"' not in side
    assert 'id="side-activity-count"' not in side  # the count is in the top bar only (#2570)
    bar = home[home.index('<header class="topbar">') : home.index("</header>")]
    assert 'id="queue-toggle"' in bar and 'aria-keyshortcuts="Alt+Q"' in bar
    assert '<div id="side-project" class="side-project"></div>' in side
    assert 'id="menu-toggle" aria-controls="sidebar" aria-expanded="false"' in home
    assert '<div class="nav-scrim" id="nav-scrim" hidden></div>' in home


def test_the_top_bar_searches_and_the_sidebar_folds(client):
    """#860: the top bar has the search with its shortcut; the sidebar footer has "Recolher menu" with
    aria-expanded, and the page reads the folded state before it is drawn (no jump on load)."""
    home = client.get("/?lang=pt").text
    side = home[home.index('<aside class="sidebar"') : home.index("</aside>")]
    assert 'id="side-collapse" aria-controls="sidebar" aria-expanded="true"' in side
    assert "Recolher menu" in side
    # 4051: the settings of the app are in the footer, above "Recolher menu", not in the places at the top
    nav, foot = side[: side.index('<div class="side-foot">')], side[side.index('<div class="side-foot">') :]
    assert 'href="/settings"' not in nav
    assert foot.index('href="/settings"') < foot.index('id="side-collapse"')
    assert "Configurações do app" in foot
    head = home[: home.index("<body")]
    assert '<script src="/static/js/shell/theme_init.js?v=' in head
    theme_init = (pages.STATIC_DIR / "js" / "shell" / "theme_init.js").read_text(encoding="utf-8")
    assert "localStorage.getItem('al-sidebar') === 'collapsed'" in theme_init
    assert 'id="search-toggle" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K"' in home
    assert "Ctrl K" in home


def test_dynamic_translation_keys_exist():
    en = messages("en")
    wanted = [f"task.{t}" for t in TASKS] + [f"task.{t}.help" for t in TASKS]
    wanted += [f"issue.{i}" for i in ISSUES] + [f"issue.{i}.help" for i in ISSUES]
    wanted += [f"step.{s}" for s in ("images", "annotations", "curation")]
    wanted += [f"ann.mode_{m}" for m in ("merge", "replace")] + [
        f"ann.mode_{m}.help" for m in ("merge", "replace")
    ]
    wanted += [f"job.status.{s}" for s in ("queued", "running", "done", "failed", "cancelled")]
    wanted += [f"metric.{m}" for m in ("brightness", "contrast", "sharpness")]
    wanted += [f"reason.{r}" for r in ("corrupt", "unsupported", "too_small")]
    wanted += [f"format.{f}" for f in ("coco", "yolo", "voc", "cvat", "folders")]
    wanted += [f"import.kind.{x}" for x in ("project", "task")]
    wanted += ["jobmsg.listing", "jobmsg.Downloading images", "jobmsg.Reading annotations"]
    wanted += ["jobmsg.Creating the project", "job.kind.import_project"]
    wanted += ["job.kind.import_folder", "job.kind.analyze", "job.kind.fiftyone"]
    wanted += ["job.kind.annotate_send", "job.kind.annotate_pull"]
    wanted += ["job.kind.sync_plan", "job.kind.sync_plan_generic", "job.kind.sync_apply"]
    wanted += [f"annotate.tool.{x}" for x in ("fiftyone", "cvat")]
    wanted += ["annotate.setup_help.cvat", "annotate.tool_removed"]
    wanted += [f"annotate.scope.{x}" for x in ("all", "unlabeled", "selected", "issue")]
    wanted += [f"annotate.status.{x}" for x in ("open", "pulled", "applied", "discarded", "closed")]
    try:
        wanted += [f"problem.{code}" for code in PROBLEMS]
    except ImportError:
        pass
    try:
        wanted += [f"threshold.{name}" for name in asdict(Thresholds())]
    except ImportError:
        pass
    assert sorted(set(wanted) - set(en)) == []


def test_js_has_no_external_resources():
    for text in (js_source(), css_source()):
        assert not re.search(r"(?:src|href|url\()\s*=?\s*[\"']?https?://", text)
    for template in (WEB / "templates").glob("*.html"):
        assert "http://" not in template.read_text(encoding="utf-8").replace("http://www.w3.org", "")


def test_the_package_ships_the_subfolders_of_the_static_files():
    """``web/static/*`` skips subfolders; the interface may keep scripts and styles in some."""
    root = Path(pages.STATIC_DIR).parents[3]
    assert '"web/static/**/*"' in (root / "pyproject.toml").read_text(encoding="utf-8")


def test_an_unknown_address_shows_the_not_found_page_but_the_api_keeps_json(tmp_path):
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")))
    page = client.get("/nothing/here", params={"lang": "pt"})
    assert page.status_code == 404 and "text/html" in page.headers["content-type"]
    assert "Página não encontrada" in page.text
    api = client.get("/api/nothing-here")
    assert api.status_code == 404 and api.json() == {"detail": "Not Found", "code": "not_found", "params": {}}
    assert client.get("/static/nothing.css").headers["content-type"].startswith("application/json")


def test_a_project_page_for_an_id_that_is_no_project_answers_404_with_the_in_app_screen(tmp_path):
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")))
    missing = client.get("/projects/987", params={"lang": "pt"})
    assert missing.status_code == 404 and 'data-project-id="987"' in missing.text
    assert '"gone": true' in missing.text.replace('":true', '": true')
    made = client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]}).json()
    ok = client.get(f"/projects/{made['id']}")
    assert ok.status_code == 200 and '"gone": true' not in ok.text.replace('":true', '": true')


def test_the_annotator_of_an_id_that_is_no_project_shows_project_not_found_as_the_project_page_does(tmp_path):
    """#3644: the annotator said "Page not found" where the project's own address said "Project not found"."""
    client = TestClient(create_app(Settings(workspace=tmp_path / "ws")))
    missing = client.get("/projects/987/annotate", params={"lang": "pt"})
    assert missing.status_code == 404 and 'data-page="project"' in missing.text
    assert 'data-project-id="987"' in missing.text
    assert client.get("/projects/x1/annotate").status_code == 404  # not a number: the generic page
    made = client.post("/api/projects", json={"name": "P", "task": "detection", "classes": ["a"]}).json()
    assert 'data-page="annotate"' in client.get(f"/projects/{made['id']}/annotate").text


def test_activity_page_and_its_sidebar_link(client):
    """#1387: the activity page has its root, and the sidebar leads to it (current on its page only)."""
    html = client.get("/activity", params={"lang": "pt"}).text
    assert 'data-page="activity"' in html and 'id="activity-root"' in html
    assert "<h1>Atividade</h1>" in html
    side = html.split('aria-label="Principal"', 1)[1].split("</nav>", 1)[0]
    assert '<a class="side-link" href="/activity" aria-current="page">' in side
    home = client.get("/", params={"lang": "pt"}).text
    assert '<a class="side-link" href="/activity">' in home


class _Elements(HTMLParser):
    """Collects the start tags of a page, in order, as ``(tag, attributes)``."""

    def __init__(self) -> None:
        super().__init__()
        self.tags: list[tuple[str, dict[str, str | None]]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.tags.append((tag, dict(attrs)))


def _elements(html: str) -> list[tuple[str, dict[str, str | None]]]:
    """Read a page's elements.

    Args:
        html: The page.

    Returns:
        The ``(tag, attributes)`` of every start tag, in document order.
    """
    parser = _Elements()
    parser.feed(html)
    return parser.tags


def test_the_project_page_has_its_skeleton_and_preloads_the_modules_before_any_script_runs(client):
    """A direct link is never blank: the page draws the loading shape and preloads the modules (#1626)."""
    tags = _elements(client.get("/projects/7").text)
    skeleton = [a for tag, a in tags if "proj-skeleton" in (a.get("class") or "").split()]
    assert skeleton, "the loading shape is in the page itself"
    assert any(tag == "div" and a.get("role") == "status" for tag, a in tags)
    assert any(tag == "link" and a.get("rel") == "modulepreload" for tag, a in tags)


def test_new_project_is_a_dialog_over_the_list(client):
    """#4063: /projects/new is the list of projects; its script opens the New project dialog over it."""
    tags = _elements(client.get("/projects/new").text)
    assert [a for _, a in tags if a.get("id") == "projects-root"]
    assert not [a for _, a in tags if a.get("id") == "new-form"], "the form is built by the dialog"
    script = (pages.STATIC_DIR / "js" / "pages" / "projects.js").read_text(encoding="utf-8")
    assert "if (location.pathname === NEW_PATH) openNewProject();" in script
