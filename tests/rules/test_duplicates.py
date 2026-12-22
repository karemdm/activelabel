"""No function body of four lines or more is written twice in ``src/activelabel``.

A helper copied into another module drifts: one copy gets the fix and the other keeps the bug. Share it (the
training workers share through ``training/workers/common.py``, the only module they all import, because they
run in the training environment without ActiveLabel). Two lines of the same body are too few to count.
"""

import ast
from collections import defaultdict
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
MIN_LINES = 4

#: ``file:function`` of the copies that stay, each with the reason.
EXCEPTIONS: set[str] = {
    # The app (no torch, ``core``) and the training environment (workers: standard library and torch only,
    # no ActiveLabel) read the calls of a checkpoint the same way; a test keeps both copies equal (#2133).
    "core/checkpoint_scan.py:direct_calls",
    "training/workers/checkpoint_classes.py:direct_calls",
}


def _body(function: ast.FunctionDef | ast.AsyncFunctionDef) -> list[ast.stmt]:
    return function.body[1:] if ast.get_docstring(function) else function.body


def _bodies(tree: ast.AST) -> list[tuple[str, int, str]]:
    found = []
    for node in ast.walk(tree):
        if not isinstance(node, FUNCTIONS) or not _body(node):
            continue
        body = _body(node)
        lines = (body[-1].end_lineno or 0) - body[0].lineno + 1
        found.append((node.name, lines, ast.dump(ast.Module(body=body, type_ignores=[]))))
    return found


def _repeated() -> list[str]:
    seen: dict[str, list[str]] = defaultdict(list)
    for path in sorted(SOURCE.rglob("*.py")):
        if "static" in path.parts:
            continue
        relative = path.relative_to(SOURCE).as_posix()
        for name, lines, key in _bodies(ast.parse(path.read_text(encoding="utf-8"))):
            if lines >= MIN_LINES:
                seen[key].append(f"{relative}:{name}")
    return sorted(", ".join(places) for places in seen.values() if len(places) > 1)


def test_no_function_body_is_repeated() -> None:
    repeated = [line for line in _repeated() if not any(place in EXCEPTIONS for place in line.split(", "))]
    assert repeated == []


def test_the_rule_sees_a_copied_helper() -> None:
    source = "def a(x):\n    y = x + 1\n    z = y * 2\n    w = z - 3\n    return w\n"
    first = _bodies(ast.parse(source))
    second = _bodies(ast.parse(source.replace("def a", "def b")))
    assert first[0][1] >= MIN_LINES and first[0][2] == second[0][2]
