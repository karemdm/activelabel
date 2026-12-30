"""Packages import only from their own layer or the layers below.

Layers, lowest first: ``core``; ``labels``; ``workspace``, ``jobs``, ``images`` and ``annotations``; the
domain packages (``datasets``, ``curation``, ``preannotate``, ``training``, ``sync``, ``fiftyone_bridge``,
``annotate``, ``importing``, ``exporting``, ``active_learning``); ``web``; ``cli``. A module never imports a
layer above its own, with the exceptions listed in ``UPWARD``, which may only shrink. Packages of the same
layer never import each other in a cycle: one of the two directions is chosen and kept (``CYCLES`` lists the
exceptions and may only shrink; an import listed in ``UPWARD`` is not counted twice).

The check reads the imports with ``ast`` (including the ones inside functions).
"""

import ast
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"

#: The layer of every package, as a number: a module may import its own layer and the ones below.
LAYERS: dict[str, int] = {
    "core": 0,
    "i18n": 0,
    "labels": 1,
    "workspace": 2,
    "jobs": 2,
    "images": 2,
    "annotations": 2,
    "datasets": 3,
    "curation": 3,
    "preannotate": 3,
    "training": 3,
    "sync": 3,
    "fiftyone_bridge": 3,
    "annotate": 3,
    "importing": 3,
    "exporting": 3,
    "active_learning": 3,
    "web": 4,
    "batch": 5,
    "cli": 5,
    "serve": 5,
}

#: Imports that go up a layer, each with the reason it stays: (package of the importer, file name, package
#: imported) -> why. A new one fails the test; fix the import and remove its line in the same change.
UPWARD: dict[tuple[str, str, str], str] = {
    ("workspace", "integrity.py", "datasets"): "the integrity check reads the stored dataset versions",
    ("workspace", "renames.py", "preannotate"): "a class rename also rewrites the pre-annotation state",
    ("workspace", "renames.py", "training"): "a class rename also rewrites the runs and models",
    ("workspace", "diagnostics.py", "training"): "the diagnostics zip describes the training environment",
}

#: Imports that close a cycle between packages of the same layer, each with the reason it stays: (package of
#: the importer, file name, package imported) -> why. A new cycle fails the test; break it, or list the import
#: that closes it here with its reason. The list may only shrink.
CYCLES: dict[tuple[str, str, str], str] = {}


def _package(dotted: str) -> str | None:
    """The package a dotted module name under ``activelabel`` belongs to (``None`` for the package root)."""
    parts = dotted.split(".")[1:]
    return parts[0] if parts else None


def _imported(tree: ast.AST) -> set[str]:
    """The packages of ``activelabel`` that a module imports, anywhere in its code."""
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.split(".")[0] == "activelabel":
            if node.module == "activelabel":
                names = (
                    a.name
                    for a in node.names
                    if (SOURCE / a.name).is_dir() or (SOURCE / f"{a.name}.py").is_file()
                )
                found.update(filter(None, (_package(f"activelabel.{name}") for name in names)))
            else:
                found.add(_package(node.module) or "")
        elif isinstance(node, ast.Import):
            found.update(_package(a.name) or "" for a in node.names if a.name.split(".")[0] == "activelabel")
    found.discard("")
    return found


def _edges() -> set[tuple[str, str, str]]:
    """Every (importer package, file name, imported package) that crosses packages."""
    edges: set[tuple[str, str, str]] = set()
    for path in sorted(SOURCE.rglob("*.py")):
        relative = path.relative_to(SOURCE)
        if len(relative.parts) == 1 and relative.stem in ("__init__", "__main__"):
            continue
        owner = relative.parts[0].removesuffix(".py")
        for target in _imported(ast.parse(path.read_text(encoding="utf-8"))):
            if target != owner:
                edges.add((owner, path.name, target))
    return edges


def test_every_package_has_a_layer():
    known = set(LAYERS)
    owners = {name for owner, _, target in _edges() for name in (owner, target)}
    assert not sorted(owners - known), f"add the package to LAYERS: {sorted(owners - known)}"


def test_no_import_goes_up_a_layer():
    up = {(o, f, t) for o, f, t in _edges() if LAYERS[t] > LAYERS[o]}
    new = sorted(up - set(UPWARD))
    assert not new, f"a package imports a layer above its own (see the layers in this file): {new}"


def test_upward_list_has_no_stale_entries():
    up = {(o, f, t) for o, f, t in _edges() if LAYERS[t] > LAYERS[o]}
    stale = sorted(set(UPWARD) - up)
    assert not stale, f"fixed or moved: remove from UPWARD: {stale}"


def _reach(graph: dict[str, set[str]], start: str) -> set[str]:
    """The packages ``start`` reaches through ``graph`` (itself only when a path leads back to it)."""
    seen: set[str] = set()
    todo = list(graph.get(start, ()))
    while todo:
        node = todo.pop()
        if node not in seen:
            seen.add(node)
            todo.extend(graph.get(node, ()))
    return seen


def _cycles(edges: set[tuple[str, str, str]]) -> list[list[str]]:
    """The groups of packages that import each other in a cycle (strongly connected, two packages or more)."""
    graph: dict[str, set[str]] = {}
    for owner, _, target in edges:
        graph.setdefault(owner, set()).add(target)
    reach = {package: _reach(graph, package) for package in graph}
    groups = {
        tuple(sorted({package} | {other for other in reach[package] if package in reach.get(other, set())}))
        for package in graph
    }
    return sorted(list(group) for group in groups if len(group) > 1)


def test_no_cycle_between_packages():
    allowed = set(UPWARD) | set(CYCLES)  # an upward import is listed (and explained) once, in UPWARD
    cycles = _cycles({edge for edge in _edges() if edge not in allowed})
    assert not cycles, f"packages import each other in a cycle (break it, see CYCLES): {cycles}"


def test_cycle_list_has_no_stale_entries():
    stale = sorted(set(CYCLES) - _edges())
    assert not stale, f"fixed or moved: remove from CYCLES: {stale}"
