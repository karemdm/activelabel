"""The HTTP status of a coded error comes from its kind, in one place (#1916).

``web/core/errors.status_of`` turns :class:`~activelabel.core.errors.NotFoundError` into 404,
:class:`~activelabel.core.errors.ConflictError` into 409 and any other coded error into 400. A route does not
pick a status by comparing an error's ``code``: the error raised carries its kind instead.
"""

import re
from pathlib import Path

WEB = Path(__file__).resolve().parents[2] / "src" / "activelabel" / "web"
#: Status picked from the code in routes still to move to the kinds; the list only shrinks.
PENDING = {
    Path("api") / "data" / "labels.py",
    Path("api") / "data" / "labels_bulk.py",
    Path("api") / "model" / "evaluation.py",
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
