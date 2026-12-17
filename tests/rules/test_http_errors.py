"""Every API error goes through ``ApiError`` or the handlers of ``web/core/errors.py``.

A route that builds an ``HTTPException`` itself can send a body without ``code`` and ``params``. Raise
:class:`~activelabel.web.core.errors.ApiError` (or use ``bad_request``, ``tool_failure``) instead.
"""

import ast
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "src" / "activelabel"
HOME = Path("web") / "core" / "errors.py"


def _builders(path: Path) -> list[int]:
    """Lines where a module calls ``HTTPException(...)``.

    Args:
        path: The module to read.

    Returns:
        The line numbers of the calls.
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return [
        node.lineno
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and getattr(node.func, "id", getattr(node.func, "attr", "")) == "HTTPException"
    ]


def test_http_exception_is_built_only_in_the_errors_module() -> None:
    found = [
        f"{path.relative_to(SOURCE).as_posix()}:{line}"
        for path in sorted(SOURCE.rglob("*.py"))
        if path.relative_to(SOURCE) != HOME
        for line in _builders(path)
    ]
    assert not found, "raise ApiError (code + params) instead of HTTPException: " + ", ".join(found)
