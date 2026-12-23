"""The HTTP status of a coded error comes from its kind, in one place (#1916).

``web/core/errors.status_of`` turns :class:`~activelabel.core.errors.NotFoundError` into 404,
:class:`~activelabel.core.errors.ConflictError` into 409 and any other coded error into 400. A route does not
pick a status by comparing an error's ``code``: the error raised carries its kind instead.
"""

import ast
import re
from pathlib import Path

WEB = Path(__file__).resolve().parents[2] / "src" / "activelabel" / "web"
#: Status picked from the code of an error that is not a coded error (runner, annotation tool); only shrinks.
PENDING = {
    Path("api") / "model" / "run_detail.py",
    Path("core") / "annotation_tools.py",
}
#: ``error.code == "..."`` / ``exc.code in (...)`` next to a status number, or a table of codes to statuses.
BY_CODE = re.compile(
    r"\d{3} if \w+\.code (==|in) |\.code in (CONFLICTS|NOT_FOUND|STATUS)\b|STATUS = \{\"\w+\": [45]\d\d"
)


def _offenders() -> list[str]:
    """The modules of ``web/`` that pick a status from an error code, outside :data:`PENDING`.

    Returns:
        ``path:line`` of each match.
    """
    found = []
    for path in sorted(WEB.rglob("*.py")):
        relative = path.relative_to(WEB)
        if relative in PENDING:
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if BY_CODE.search(line):
                found.append(f"{relative}:{number}")
    return found


def test_no_route_picks_a_status_from_an_error_code() -> None:
    assert _offenders() == []


def test_the_pending_list_only_names_modules_that_still_need_it() -> None:
    stale = [
        str(p) for p in PENDING if not any(BY_CODE.search(x) for x in (WEB / p).read_text().splitlines())
    ]
    assert stale == []


#: Modules that still translate a ``...NotFound`` error to a 404 by hand; the list only shrinks (#1916).
MANUAL_NOT_FOUND = {
    "api/curation/curation.py",
    "api/curation/label_check.py",
    "api/model/batch_predict.py",
    "api/model/evaluation.py",
    "api/model/gradcam.py",
    "api/model/models.py",
    "api/model/preannotate.py",
    "api/model/run_detail.py",
    "api/model/training.py",
    "api/workspace/tasks.py",
    "core/state.py",
}


def _name_of(node: ast.expr) -> str:
    """The last name of an exception type (``a.b.C`` gives ``C``).

    Args:
        node: The type expression of an ``except``.

    Returns:
        The name, or an empty text for anything else.
    """
    if isinstance(node, ast.Name):
        return node.id
    return node.attr if isinstance(node, ast.Attribute) else ""


def _raises_not_found(handler: ast.ExceptHandler) -> bool:
    """Whether an ``except ...NotFound`` handler answers by raising a 404 itself.

    Args:
        handler: The handler to look at.

    Returns:
        True for ``except SomeNotFound: raise ApiError(404, ...)`` (or ``HTTPException``).
    """
    types = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    if not any(t is not None and _name_of(t).endswith("NotFound") for t in types):
        return False
    for node in ast.walk(handler):
        if isinstance(node, ast.Call) and _name_of(node.func) in ("ApiError", "HTTPException", "_missing"):
            first = node.args[0] if node.args else None
            if _name_of(node.func) == "_missing" or (isinstance(first, ast.Constant) and first.value == 404):
                return True
    return False


def _manual_not_found() -> dict[str, int]:
    """How many manual ``except ...NotFound`` to 404 translations each module of ``web/`` has.

    Returns:
        The count per module (path relative to ``web/``, with ``/``), only for modules that have any.
    """
    found: dict[str, int] = {}
    for path in sorted(WEB.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        count = sum(
            _raises_not_found(h) for t in ast.walk(tree) if isinstance(t, ast.Try) for h in t.handlers
        )
        if count:
            found[path.relative_to(WEB).as_posix()] = count
    return found


def test_a_not_found_error_reaches_the_central_handler() -> None:
    """A domain ``NotFound`` is a ``NotFoundError``: routes do not turn it into a 404 by hand."""
    assert set(_manual_not_found()) - MANUAL_NOT_FOUND == set()


def test_the_manual_list_only_names_modules_that_still_need_it() -> None:
    assert MANUAL_NOT_FOUND - set(_manual_not_found()) == set()
