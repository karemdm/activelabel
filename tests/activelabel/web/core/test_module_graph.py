from __future__ import annotations

import re

from activelabel.web.core import module_graph
from activelabel.web.core.module_graph import PAGE_MODULES, page_modules, static_closure, static_imports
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
    """Every page module that main.js imports on demand is preloaded by its template, and each file exists."""
    main = (JS / "main.js").read_text(encoding="utf-8")
    loaded = set(re.findall(r"import\('\./([^']+)'\)", main))
    named = {m for modules in PAGE_MODULES.values() for m in modules}
    assert loaded == named
    assert all((JS / m).is_file() for m in named)
    assert all((WEB_DIR / "templates" / t).is_file() for t in PAGE_MODULES)
    assert not any(m.startswith("pages/") for m in static_closure(JS, ["main.js"]))
