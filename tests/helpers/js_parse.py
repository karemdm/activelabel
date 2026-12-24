"""Read the interface's JavaScript by its structure (code, declarations, blocks), not by its spelling.

A rule that looks for a name must not be fooled by a comment, a string or a refactor that moves the code to
another file; these helpers give the rules the code with comments and string contents blanked out, the
declarations of a module, and the body of a function or object found by matching its braces.
"""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path

from activelabel.web.core import pages

STATIC_JS = Path(pages.STATIC_DIR) / "js"
_TOKEN = re.compile(
    r"//[^\n]*|/\*.*?\*/|'(?:\\.|[^'\\\n])*'|\"(?:\\.|[^\"\\\n])*\"|`(?:\\.|[^`\\])*`",
    re.S,
)


def _blank(match: re.Match[str]) -> str:
    """Blank out one comment (all of it) or string (its inside), keeping every line break."""
    token = match.group(0)
    if token.startswith(("//", "/*")):
        return re.sub(r"[^\n]", " ", token)
    return token[0] + re.sub(r"[^\n]", " ", token[1:-1]) + token[-1]


def code_only(text: str) -> str:
    """Blank out comments and the inside of string literals, keeping every offset and line break.

    Args:
        text: JavaScript source.

    Returns:
        The same text with comments replaced by spaces and strings reduced to their quotes.
    """
    return _TOKEN.sub(_blank, text)


@lru_cache(maxsize=1)
def modules() -> dict[str, str]:
    """Read every module of the interface.

    Returns:
        Path relative to ``static/js`` (forward slashes) to the file's text.
    """
    return {
        p.relative_to(STATIC_JS).as_posix(): p.read_text("utf-8") for p in sorted(STATIC_JS.rglob("*.js"))
    }


def block_after(code: str, start: int) -> str:
    """Return the ``{ ... }`` block that opens at or after ``start``, matched by its braces.

    Args:
        code: Source with strings blanked (see ``code_only``).
        start: Offset to search from.

    Returns:
        The text between the braces, braces included.
    """
    begin = code.index("{", start)
    depth = 0
    for index in range(begin, len(code)):
        depth += code[index] == "{"
        depth -= code[index] == "}"
        if not depth:
            return code[begin : index + 1]
    raise ValueError("unbalanced braces")


def function_body(code: str, name: str) -> str:
    """Return the body of a function declared as ``function name`` or ``const name = (...) =>``.

    Args:
        code: Source with strings blanked.
        name: The function's name.

    Returns:
        Its braces and what they hold.
    """
    found = re.search(rf"(?:function\s+{name}\s*\(|const\s+{name}\s*=\s*(?:async\s*)?\()", code)
    if found is None:
        raise KeyError(name)
    return block_after(code, found.end())


def object_keys(text: str, declaration: str) -> set[str]:
    """Return the top-level keys of the object literal that follows ``declaration``.

    Args:
        text: JavaScript source.
        declaration: The text before the ``{``, such as ``const ERROR_PARAMS =``.

    Returns:
        The names used as keys, one nesting level deep.
    """
    code = code_only(text)
    body = block_after(code, code.index(declaration))
    keys, depth = set(), 0
    for line_start, char in enumerate(body):
        depth += char in "{[("
        depth -= char in "}])"
        if depth == 1 and char in ",{":
            match = re.match(r"\s*(\w+)\s*:", body[line_start + 1 :])
            if match:
                keys.add(match.group(1))
    return keys


def number_constant(text: str, name: str) -> int:
    """Return the value of ``const NAME = <integer>``.

    Args:
        text: JavaScript source.
        name: The constant's name.

    Returns:
        Its integer value.
    """
    return int(re.search(rf"const\s+{name}\s*=\s*(\d+)\b", code_only(text)).group(1))
