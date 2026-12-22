"""A route checks that the project is idle and writes inside the project's admission lock (#1912).

``state.busy(...)`` alone checks without holding the lock, so a job could be queued between the check and the
write. A route that writes uses ``with state.idle(...)``; ``busy`` alone is only an early refusal before
``state.jobs.submit_if_idle``, which checks again under the lock.
"""

import ast
from pathlib import Path

WEB = Path(__file__).resolve().parents[2] / "src" / "activelabel" / "web"
HOME = Path("core") / "state.py"


def _calls(node: ast.AST, name: str) -> list[ast.Call]:
    """The calls of a method with this name inside a node.

    Args:
        node: The function to read.
        name: The method name (``busy``, ``submit_if_idle``...).

    Returns:
        The calls.
    """
    return [
        call
        for call in ast.walk(node)
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == name
    ]


def _unlocked_checks(path: Path) -> list[int]:
    """Lines of a module where a function calls ``busy`` without queueing through ``submit_if_idle``.

    Args:
        path: The module to read.

    Returns:
        The line numbers of those ``busy`` calls.
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    lines = []
    for function in ast.walk(tree):
        if not isinstance(function, ast.FunctionDef) or _calls(function, "submit_if_idle"):
            continue
        lines += [call.lineno for call in _calls(function, "busy")]
    return lines


def test_a_route_that_writes_checks_the_project_inside_the_admission_lock() -> None:
    found = [
        f"{path.relative_to(WEB).as_posix()}:{line}"
        for path in sorted(WEB.rglob("*.py"))
        if path.relative_to(WEB) != HOME
        for line in _unlocked_checks(path)
    ]
    assert not found, "use `with state.idle(...)` around the check and the write: " + ", ".join(found)
