"""Which JavaScript modules a page needs, read from the static ``import`` lines of the modules.

``main.js`` imports the shell statically and (through ``page_start.js``) the module of each page with
``import()`` (only on that page). The page preloads (``<link rel="modulepreload">``) the static graph of
``main.js`` and of its own page module, so the browser asks for all of them at once instead of discovering
them one import level at a time, and asks for none of the modules of the other pages. The project page
loads each of its steps the same way (``cv/project/lazy_steps.js``): the page gets the list of each step's
modules (:func:`step_modules`) and preloads the list of a step when the step is first needed (#2463).
"""

from __future__ import annotations

import posixpath
import re
from pathlib import Path

#: Static ``import ... from '...'``, ``export ... from '...'`` and bare ``import '...'``
#: (not ``import('...')``, which loads a module only when it runs).
STATIC_IMPORT = re.compile(r"""^\s*(?:import|export)\s*(?:[^'";(]*?\bfrom\s*)?(['"])([^'"\n]+)\1""", re.M)

#: The page module(s) that ``page_start.js`` loads with ``import()`` for each template; a template not here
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

#: The module of each step of the project page, which ``cv/project/lazy_steps.js`` loads with
#: ``import()`` the first time the step is needed.
PROJECT_STEPS: dict[str, str] = {
    "overview": "cv/project/overview.js",
    "images": "cv/images/images.js",
    "explore": "cv/explore/explore.js",
    "curation": "cv/curation/curation.js",
    "annotations": "cv/annotations/annotations.js",
    "datasets": "cv/datasets/datasets.js",
    "training": "cv/training/training.js",
    "models": "cv/models/models.js",
    "settings": "cv/project/project_settings.js",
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


#: The static imports of each module already read (``None``: no such file), shared by the closures of one
#: version of the static files so that a module is read once, not once per page and step.
ImportMemo = dict[str, "list[str] | None"]


def _imports_of(base: Path, module: str, memo: ImportMemo) -> list[str] | None:
    """:func:`static_imports` of one module, read once per ``memo``.

    Args:
        base: The ``static/js`` folder.
        module: The module, relative to ``base``.
        memo: The imports already read.

    Returns:
        The imported modules, or None when the module is not a file.
    """
    if module not in memo:
        try:
            memo[module] = static_imports(base, module)
        except OSError:  # no such file (or a folder): not a module
            memo[module] = None
    return memo[module]


def static_closure(base: Path, roots: list[str], memo: ImportMemo | None = None) -> list[str]:
    """Every module that the roots load before they run: themselves and their static imports, transitively.

    Args:
        base: The ``static/js`` folder.
        roots: The modules to start from, relative to ``base``.
        memo: Imports already read, shared between calls on the same files (a new one when omitted).

    Returns:
        The modules, relative to ``base``, sorted.
    """
    memo = {} if memo is None else memo
    seen: set[str] = set()
    pending = list(roots)
    while pending:
        module = pending.pop()
        if module in seen:
            continue
        imports = _imports_of(base, module, memo)
        if imports is None:
            continue
        seen.add(module)
        pending += imports
    return sorted(seen)


def page_modules(base: Path, template: str, memo: ImportMemo | None = None) -> list[str]:
    """The modules one page needs: ``main.js`` with its static graph, and the graph of the page's own module.

    Args:
        base: The ``static/js`` folder.
        template: The template name of the page (``project.html``...).
        memo: Imports already read (see :func:`static_closure`).

    Returns:
        The modules, relative to ``base``, sorted.
    """
    return static_closure(base, ["main.js", *PAGE_MODULES.get(template, ())], memo)


def step_modules(base: Path, memo: ImportMemo | None = None) -> dict[str, list[str]]:
    """The modules each step of the project page adds to what the page already preloads.

    Args:
        base: The ``static/js`` folder.
        memo: Imports already read (see :func:`static_closure`); the steps share one in any case.

    Returns:
        For each step of :data:`PROJECT_STEPS`, the modules of its static graph that are not in
        ``page_modules(base, "project.html")``, relative to ``base`` and sorted.
    """
    memo = {} if memo is None else memo
    shared = set(page_modules(base, "project.html", memo))
    return {
        step: [m for m in static_closure(base, [root], memo) if m not in shared]
        for step, root in PROJECT_STEPS.items()
    }
