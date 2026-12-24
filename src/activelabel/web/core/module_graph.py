"""Which JavaScript modules a page needs, read from the static ``import`` lines of the modules.

``main.js`` imports the shell statically and the module of each page with ``import()`` (only on that
page). The page preloads (``<link rel="modulepreload">``) the static graph of ``main.js`` and of its own
page module, so the browser asks for all of them at once instead of discovering them one import level at a
time, and asks for none of the modules of the other pages.
"""

from __future__ import annotations

import posixpath
import re
from pathlib import Path

#: Static ``import ... from '...'``, ``export ... from '...'`` and bare ``import '...'``
#: (not ``import('...')``, which loads a module only when it runs).
STATIC_IMPORT = re.compile(r"""^\s*(?:import|export)\s*(?:[^'";(]*?\bfrom\s*)?(['"])([^'"\n]+)\1""", re.M)

#: The page module(s) that ``main.js`` loads with ``import()`` for each template; a template that is not here
#: (the 404 page) needs only the shell. The annotator page opens either the annotator or the review queue.
PAGE_MODULES: dict[str, tuple[str, ...]] = {
    "projects.html": ("pages/projects.js",),
    "new_project.html": ("pages/new.js",),
    "import_project.html": ("pages/import.js",),
    "project.html": ("pages/project.js",),
    "settings.html": ("pages/settings.js",),
    "activity.html": ("pages/activity.js",),
    "annotate.html": ("pages/annotator.js", "pages/annotator_review.js"),
}


def static_imports(base: Path, module: str) -> list[str]:
    """The modules that one module imports statically, resolved against its folder.

    Args:
        base: The ``static/js`` folder.
        module: The module, as a path relative to ``base`` with forward slashes.

    Returns:
        The imported paths relative to ``base`` (relative specifiers only), in order.
    """
    text = (base / module).read_text(encoding="utf-8")
    folder = posixpath.dirname(module)
    return [
        posixpath.normpath(posixpath.join(folder, m.group(2)))
        for m in STATIC_IMPORT.finditer(text)
        if m.group(2).startswith(".")
    ]


def static_closure(base: Path, roots: list[str]) -> list[str]:
    """Every module that the roots load before they run: themselves and their static imports, transitively.

    Args:
        base: The ``static/js`` folder.
        roots: The modules to start from, relative to ``base``.

    Returns:
        The modules, relative to ``base``, sorted.
    """
    seen: set[str] = set()
    pending = list(roots)
    while pending:
        module = pending.pop()
        if module in seen or not (base / module).is_file():
            continue
        seen.add(module)
        pending += static_imports(base, module)
    return sorted(seen)


def page_modules(base: Path, template: str) -> list[str]:
    """The modules one page needs: ``main.js`` with its static graph, and the graph of the page's own module.

    Args:
        base: The ``static/js`` folder.
        template: The template name of the page (``project.html``...).

    Returns:
        The modules, relative to ``base``, sorted.
    """
    return static_closure(base, ["main.js", *PAGE_MODULES.get(template, ())])
