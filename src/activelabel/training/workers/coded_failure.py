"""The base of the failures of a run that carry a code (no torch, so the checkpoint modules use it)."""

from __future__ import annotations

from typing import Any


class CodedFailure(Exception):
    """A failure the interface can translate: a readable message plus a ``code`` and its ``params``.

    The code is a key ``error.<code>`` of ActiveLabel's translations; the worker sends it in its ``error``
    event (see :func:`coded`).
    """

    code = "training_failed"

    def __init__(self, message: str, code: str = "", **params: Any) -> None:
        """Keep the message, the code and its parameters.

        Args:
            message: the readable (English) message.
            code: the translation code; the class default when empty.
            **params: values the translated text names (for example ``device``).
        """
        super().__init__(message)
        self.code = code or type(self).code
        self.params = params
