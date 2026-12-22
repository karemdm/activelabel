"""Failures say what to do next, and no text talks about the user's computer (#2023)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from activelabel import i18n

I18N_DIR = Path(i18n.__file__).parent
LANGUAGES = ("en", "pt")
#: What a failure text says before its technical detail, per language.
NEXT_STEP = {"en": "Try again", "pt": "Tente de novo"}
DETAIL = {"en": "Detail: {error}", "pt": "Detalhe: {error}"}
COMPUTER = re.compile(
    r"\b(this computer|this machine|neste computador|deste computador|o seu computador)\b", re.I
)
#: Texts whose raw error is the whole message because nothing failed (the result of a check).
NOT_FAILURES = {"md.onnx_unchecked"}


def _texts(lang: str) -> dict[str, str]:
    """Return the texts of a language.

    Args:
        lang: ``en`` or ``pt``.

    Returns:
        The key to text mapping of its file.
    """
    return json.loads((I18N_DIR / f"{lang}.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("lang", LANGUAGES)
def test_a_failure_with_the_raw_error_says_what_to_do_and_ends_with_the_detail(lang: str) -> None:
    """Each text that shows the exception names a next step and puts the technical text last."""
    bad = [
        key
        for key, text in _texts(lang).items()
        if "{error}" in text
        and key not in NOT_FAILURES
        and not (NEXT_STEP[lang] in text and text.endswith(DETAIL[lang]))
    ]
    assert not bad, f"say what to do and end with the detail: {bad}"


@pytest.mark.parametrize("lang", LANGUAGES)
def test_no_text_talks_about_the_computer_of_the_person(lang: str) -> None:
    """The interface never says "this computer"."""
    found = [key for key, text in _texts(lang).items() if COMPUTER.search(text)]
    assert not found, f"do not mention the computer: {found}"
