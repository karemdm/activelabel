"""Errors with a stable code, so the interface can show them in its own language.

The ``message`` is English (for the API and the logs); the web layer sends ``code`` and ``params``
next to it, and the interface translates by code, filling the text with the params.

The class says what kind of refusal it is, and the web layer turns the kind into the HTTP status in one
place: :class:`CodedError` is a rejected input (400), :class:`NotFoundError` something that does not exist
(404) and :class:`ConflictError` a request the state of the project refuses for now (409).
"""

from __future__ import annotations

from typing import Any, ClassVar


class CodedError(ValueError):
    """A rejected input (HTTP 400 at the web layer) with a code the interface can translate.

    A ``ValueError``, so code that handles bad input in general keeps working.

    Attributes:
        code: stable identifier, e.g. ``project_name_taken``. A class whose failures often have none sets
            ``FALLBACK_CODE``: the code the web layer sends then (the interface shows the English message).
        params: values the translated text needs, e.g. ``{"name": "Cats"}``.
    """

    FALLBACK_CODE: ClassVar[str] = ""

    def __init__(self, code: str, message: str, /, **params: Any) -> None:
        """Build the error (``code`` and ``message`` are positional: a param may be called ``code``).

        Args:
            code: stable identifier, e.g. ``project_name_taken``.
            message: English text for the API and the logs.
            **params: values the translated text needs.
        """
        super().__init__(message)
        self.code = code
        self.params = params


class NotFoundError(CodedError):
    """Something the request names that does not exist (HTTP 404 at the web layer): a task, a job, a run..."""


class ConflictError(CodedError):
    """A request the state of the project refuses for now (HTTP 409 at the web layer).

    For example a search before the similarity map exists, or a job that is already queued or running.
    """


class RecordNotFound(NotFoundError, KeyError):
    """A record looked up by number or id that does not exist: a task, a run, a model, a dataset version...

    Also a ``KeyError``, for the code that looks records up. A subclass sets ``KIND`` (code and English text).
    """

    KIND: ClassVar[tuple[str, str]] = ("record_not_found", "This record does not exist.")

    def __init__(self, ref: object = "", **params: Any) -> None:
        """Build the error with the code and text of its class.

        Args:
            ref: what was looked up (kept for the log, not in the text).
            **params: values the translated text needs.
        """
        code, message = self.KIND
        super().__init__(code, message, **params)
        self.ref = ref

    def __str__(self) -> str:
        """The English text, without the quotes ``KeyError`` would put around it.

        Returns:
            The message.
        """
        return str(self.args[0])
