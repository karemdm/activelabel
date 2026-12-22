"""Every request body of the API refuses fields it does not know (#1913).

A body class built straight on ``BaseModel`` drops a misspelled field and the route answers 200 with the
default (``{"trian": 50}`` created a 70/20/10 split). Bodies derive from
``activelabel.web.core.api_common.Body``.
"""

import ast
from pathlib import Path

WEB = Path(__file__).resolve().parents[2] / "src" / "activelabel" / "web"


def _direct_models(path: Path) -> list[str]:
    """The classes of a module that derive from ``BaseModel`` itself.

    Args:
        path: The module to read.

    Returns:
        ``file:line`` of each such class.
    """
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return [
        f"{path.relative_to(WEB).as_posix()}:{node.lineno}"
        for node in ast.walk(tree)
        if isinstance(node, ast.ClassDef)
        and any(getattr(base, "id", getattr(base, "attr", "")) == "BaseModel" for base in node.bases)
    ]


def test_bodies_derive_from_the_strict_base() -> None:
    found = [
        item
        for path in sorted(WEB.rglob("*.py"))
        if path.name != "api_common.py"
        for item in _direct_models(path)
    ]
    assert not found, "derive from api_common.Body (extra='forbid'), not BaseModel: " + ", ".join(found)
