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


_COMMENT = re.compile(r"/\*.*?\*/", re.S)


def _split_blocks(text: str) -> list[tuple[str, str]]:
    """Cut a style text into its top-level ``prelude { body }`` blocks.

    Args:
        text: Style text without comments.

    Returns:
        ``(prelude, body)`` pairs; a block inside ``body`` (a ``@media`` rule) is left for the caller.
    """
    blocks: list[tuple[str, str]] = []
    depth = 0
    start = 0
    prelude = ""
    for index, char in enumerate(text):
        if char == "{":
            if depth == 0:
                prelude = text[start:index].strip()
                start = index + 1
            depth += 1
        elif char == "}" and depth:
            depth -= 1
            if depth == 0:
                blocks.append((prelude, text[start:index]))
                start = index + 1
    return blocks


def _declarations(body: str) -> dict[str, str]:
    """Read the ``property: value`` pairs of a rule body (the last one of a repeated property wins).

    Args:
        body: The text between the braces of a rule.

    Returns:
        Property name to value, whitespace collapsed.
    """
    pairs = (part.split(":", 1) for part in body.split(";") if ":" in part)
    return {name.strip(): " ".join(value.split()) for name, value in pairs}


def css_rules(css: str, media: str = "") -> list[tuple[str, str, dict[str, str]]]:
    """Parse style text into its rules, so a test reads declarations and not the spelling of the file.

    Args:
        css: Style text (comments are ignored).
        media: The ``@media`` condition the rules sit in (used by the recursion; leave empty).

    Returns:
        ``(media, selector, declarations)`` for each selector of each rule, in file order; ``media`` is the
        condition of the enclosing ``@media`` block or an empty string.
    """
    rules: list[tuple[str, str, dict[str, str]]] = []
    for prelude, body in _split_blocks(_COMMENT.sub("", css)):
        if prelude.startswith("@media"):
            rules += css_rules(body, prelude.removeprefix("@media").strip())
        elif not prelude.startswith("@"):
            found = _declarations(body)
            rules += [(media, " ".join(s.split()), found) for s in prelude.split(",") if s.strip()]
    return rules


def css_value(css: str, selector: str, prop: str, media: str = "") -> str | None:
    """The value a rule gives a property, wherever the rule sits in the style files.

    Args:
        css: Style text, as ``css_source()`` returns.
        selector: One selector exactly as written in a rule (``.job``, ``table.dt tr.dt-detail > td``).
        prop: The property name (``overflow-wrap``).
        media: The ``@media`` condition the rule must sit in; empty for a rule outside any.

    Returns:
        The value of the last declaration of ``prop`` among the matching rules, or None when there is none.
    """
    value = None
    for rule_media, rule_selector, declared in css_rules(css):
        if rule_selector == selector and rule_media == media and prop in declared:
            value = declared[prop]
    return value
