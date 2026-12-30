from __future__ import annotations

import posixpath
import re

from activelabel.web.core import module_graph
from activelabel.web.core.module_graph import (
    PAGE_MODULES,
    PROJECT_STEPS,
    page_modules,
    static_closure,
    static_imports,
    step_modules,
)
from activelabel.web.core.pages import STATIC_DIR, WEB_DIR

JS = STATIC_DIR / "js"


def _write(base, files):
    for name, text in files.items():
        (base / name).parent.mkdir(parents=True, exist_ok=True)
        (base / name).write_text(text, encoding="utf-8")


def test_static_imports_follow_from_and_bare_imports_but_not_import_calls(tmp_path):
    _write(
        tmp_path,
        {
            "pages/p.js": (
                "import { a } from '../shell/a.js';\n"
                'import {\n  b,\n  c,\n} from "./b.js";\n'
                "import './side.js';\n"
                "export { d } from '../shell/d.js';\n"
                "const later = () => import('./lazy.js');\n"
                "/** @type {import('./typed.js').T} */\n"
            )
        },
    )
    found = static_imports(tmp_path, "pages/p.js")
    assert found == ["shell/a.js", "pages/b.js", "pages/side.js", "shell/d.js"]


def test_static_closure_is_transitive_sorted_and_skips_missing_files(tmp_path):
    _write(
        tmp_path,
        {
            "main.js": "import './a.js';\n",
            "a.js": "import './b.js';\nimport './gone.js';\n",
            "b.js": "import './a.js';\n",
            "other.js": "",
        },
    )
    assert static_closure(tmp_path, ["main.js"]) == ["a.js", "b.js", "main.js"]


def test_page_modules_add_the_page_module_to_the_shell(tmp_path, monkeypatch):
    _write(
        tmp_path,
        {
            "main.js": "import './shell.js';\n",
            "shell.js": "",
            "pages/x.js": "import './y.js';\n",
            "pages/y.js": "",
        },
    )
    monkeypatch.setattr(module_graph, "PAGE_MODULES", {"x.html": ("pages/x.js",)})
    assert page_modules(tmp_path, "x.html") == ["main.js", "pages/x.js", "pages/y.js", "shell.js"]
    assert page_modules(tmp_path, "notfound.html") == ["main.js", "shell.js"]


def test_page_modules_match_what_main_js_loads_on_demand():
    """Every page module that page_start.js loads on demand is preloaded by its template and exists."""
    starter = (JS / "page_start.js").read_text(encoding="utf-8")
    loaded = set(re.findall(r"import\('\./([^']+)'\)", starter))
    named = {m for modules in PAGE_MODULES.values() for m in modules}
    assert loaded == named
    assert all((JS / m).is_file() for m in named)
    assert all((WEB_DIR / "templates" / t).is_file() for t in PAGE_MODULES)
    assert not any(m.startswith("pages/") for m in static_closure(JS, ["main.js"]))


def test_step_modules_are_what_each_step_adds_to_the_project_page(tmp_path, monkeypatch):
    _write(
        tmp_path,
        {
            "main.js": "import './shell.js';\n",
            "shell.js": "",
            "pages/project.js": "import '../frame.js';\n",
            "frame.js": "",
            "steps/a.js": "import '../frame.js';\nimport './a_part.js';\n",
            "steps/a_part.js": "import '../shell.js';\n",
            "steps/b.js": "",
        },
    )
    monkeypatch.setattr(module_graph, "PAGE_MODULES", {"project.html": ("pages/project.js",)})
    monkeypatch.setattr(module_graph, "PROJECT_STEPS", {"a": "steps/a.js", "b": "steps/b.js"})
    assert step_modules(tmp_path) == {"a": ["steps/a.js", "steps/a_part.js"], "b": ["steps/b.js"]}


def test_project_steps_match_what_the_page_loads_on_demand():
    """Each step that lazy_steps.js loads with import() is named, with the same module, and the page
    itself does not import any step statically (#2463)."""
    lazy = (JS / "cv/project/lazy_steps.js").read_text(encoding="utf-8")
    loaded = {
        step: posixpath.normpath(posixpath.join("cv/project", path))
        for step, path in re.findall(r"^\s*(\w+): \(\) => import\('([^']+)'\)", lazy, re.M)
    }
    assert loaded == PROJECT_STEPS
    frame = set(page_modules(JS, "project.html"))
    assert not frame & set(PROJECT_STEPS.values())
    assert all(modules for modules in step_modules(JS).values())


def test_a_shared_memo_reads_each_module_once(monkeypatch):
    """The pages and the steps share their static imports: each module is read once, not once per graph."""
    reads: list[str] = []
    real = module_graph.static_imports
    monkeypatch.setattr(
        module_graph, "static_imports", lambda base, module: reads.append(module) or real(base, module)
    )
    memo: module_graph.ImportMemo = {}
    expected = {template: page_modules(JS, template) for template in PAGE_MODULES}
    expected_steps = step_modules(JS)
    reads.clear()
    assert {template: page_modules(JS, template, memo) for template in PAGE_MODULES} == expected
    assert step_modules(JS, memo) == expected_steps
    assert reads and len(reads) == len(set(reads))
