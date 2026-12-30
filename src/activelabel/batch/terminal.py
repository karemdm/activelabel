"""The lines a command prints on standard error: one prefix, the settings language, JSON if asked."""

from __future__ import annotations

import json
import sys
from typing import Any

from activelabel.core.config import Settings
from activelabel.i18n import translate

PREFIX = "activelabel: "


def text(key: str, **params: Any) -> str:
    """The text of ``key`` in the language of the settings (``ACTIVELABEL_LANG``).

    Args:
        key: The key of the text (``cli.<name>``).
        **params: The values of its placeholders.

    Returns:
        The text.
    """
    return translate(key, Settings.from_env().language, **params)


def emit(kind: str, code: str, detail: str, params: dict[str, Any], as_json: bool) -> None:
    """Print one line on standard error: ``activelabel: <detail>`` or, with ``--json``, one JSON object.

    Args:
        kind: ``error``, ``warning`` or ``notice``: the key of the JSON object and, for a warning, the word
            after the prefix.
        code: The code of the line (the text key or the code of the failure).
        detail: The text to show.
        params: The values of the text, for scripts.
        as_json: Print ``{kind: {"code", "detail", "params"}}`` on one line, so every line of standard error
            parses as JSON.
    """
    if as_json:
        body = {"code": code, "detail": detail, "params": params}
        print(json.dumps({kind: body}, ensure_ascii=False), file=sys.stderr)
    else:
        label = "warning: " if kind == "warning" else ""
        print(f"{PREFIX}{label}{detail}", file=sys.stderr)


def warn(key: str, as_json: bool = False, **params: Any) -> None:
    """Print a warning: it says the next action, with the same prefix in every command.

    Args:
        key: The key of the text (``cli.warn_*``).
        as_json: Print it as a JSON line (see :func:`emit`).
        **params: The values of the text.
    """
    emit("warning", key, text(key, **params), params, as_json)


def note(key: str, as_json: bool = False, **params: Any) -> None:
    """Print an information line of a command.

    Args:
        key: The key of the text (``cli.<name>``).
        as_json: Print it as a JSON line (see :func:`emit`).
        **params: The values of the text.
    """
    emit("notice", key, text(key, **params), params, as_json)
