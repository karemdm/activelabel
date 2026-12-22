"""The English texts use US spelling everywhere, never the British forms (#2020)."""

from __future__ import annotations

import json
import re
from pathlib import Path

from activelabel import i18n

EN = Path(i18n.__file__).parent / "en.json"

#: British stems the interface used to mix with the US ones.
BRITISH = re.compile(
    r"\b(colour\w*|licen[cs]e?s?|cancell\w+|\w+is(?:ation|ations|ed|es|ing)|synchronis\w+|centre\w*"
    r"|neighbour\w*|catalogue\w*|labell\w+|unlabell\w+|grey\w*|favour\w*|behaviour\w*|learnt|analyse\w*)\b",
    re.IGNORECASE,
)
#: Words the pattern catches that are the same in US English.
ALLOWED = {
    "license",
    "licenses",
    "licensed",
    "analyses",
    "rises",
    "raising",
    "promised",
    "advised",
    "revised",
    "supervised",
    "devised",
}


def _british(text: str) -> list[str]:
    """Return the British forms found in a text.

    Args:
        text: An English interface text.

    Returns:
        The matched words that are not spelled the US way.
    """
    text = re.sub(r"\{[^}]*\}", "", text)  # placeholder names are code, not text
    return [w for w in BRITISH.findall(text) if w.lower() not in ALLOWED]


def test_english_texts_use_us_spelling() -> None:
    """No value of en.json carries a British spelling."""
    texts = json.loads(EN.read_text(encoding="utf-8"))
    found = {key: _british(text) for key, text in texts.items() if isinstance(text, str) and _british(text)}
    assert not found, f"use the US spelling: {found}"


def test_the_check_flags_british_forms() -> None:
    """The pattern does catch the forms it is meant to."""
    for word in ("colour", "cancelled", "licence", "synchronise", "centre", "neighbours", "normalised"):
        assert _british(f"The {word} here"), word
    assert not _british("The color, license and canceled neighbors")
