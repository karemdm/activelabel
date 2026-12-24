"""No function or class is defined inside the body of a function.

A nested ``def``/``async def``/``class`` hides code from tests and from readers: it cannot be imported, called
or covered on its own. Move it to module level (or to a method of a class). Methods of a class and lambdas are
fine; what counts is a definition whose nearest enclosing scope is a function.

The rule covers ``src/activelabel`` and ``tests``. ``BASELINE`` lists today's offenders as
``file:Outer.function.inner`` (path relative to ``src/activelabel`` or, for a test, to ``tests``).
It may only shrink: a new offender fails the test, and so does an entry that no longer exists, so remove an
entry in the same change that moves the code out.
"""

import ast
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "src" / "activelabel"
TESTS = ROOT / "tests"
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)

BASELINE: set[str] = set()  # every nested definition is gone; keep it empty


def _visit(node: ast.AST, scopes: list[ast.AST], relative: str, found: set[str]) -> None:
    """Collect in ``found`` the definitions under ``node`` whose nearest enclosing scope is a function."""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (*FUNCTIONS, ast.ClassDef)):
            if scopes and isinstance(scopes[-1], FUNCTIONS):
                found.add(f"{relative}:{'.'.join(s.name for s in scopes)}.{child.name}")
            _visit(child, [*scopes, child], relative, found)
        else:
            _visit(child, scopes, relative, found)


def _nested_definitions(path: Path, base: Path) -> set[str]:
    found: set[str] = set()
    _visit(ast.parse(path.read_text(encoding="utf-8")), [], path.relative_to(base).as_posix(), found)
    return found


def _all_nested() -> set[str]:
    return {
        name
        for base in (SOURCE, TESTS)
        for path in sorted(base.rglob("*.py"))
        for name in _nested_definitions(path, base)
    }


def test_no_new_nested_definitions():
    new = sorted(_all_nested() - BASELINE)
    assert not new, f"definitions nested in a function (move them to module level): {new}"


def test_baseline_has_no_stale_entries():
    stale = sorted(BASELINE - _all_nested())
    assert not stale, f"fixed or renamed: remove from BASELINE: {stale}"
