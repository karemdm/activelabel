"""One way for the tests to read the front-end JavaScript and CSS, whatever files they are split into."""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path

from activelabel.web.core import pages

STATIC = Path(pages.STATIC_DIR)


@lru_cache(maxsize=1)
def js_source() -> str:
    """Read all the JavaScript of the interface as one text.

    Returns:
        The text of every ``*.js`` file under the static folder (subfolders included), sorted by path and
        joined with a newline.
    """
    return "\n".join(path.read_text(encoding="utf-8") for path in sorted(STATIC.rglob("*.js")))


@lru_cache(maxsize=1)
def css_source() -> str:
    """Read all the style rules of the interface as one text, in the order the page loads them.

    Returns:
        The text of every style file ``base.html`` links after ``tokens.css`` (``css/*``, then ``app.css``),
        joined with a newline.
    """
    page = (STATIC.parent / "templates" / "base.html").read_text(encoding="utf-8")
    names = re.findall(r'href="/static/([^"?]+\.css)', page)
    return "\n".join((STATIC / name).read_text(encoding="utf-8") for name in names if name != "tokens.css")
