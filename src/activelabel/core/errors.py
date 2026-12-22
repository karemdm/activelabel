"""Errors with a stable code, so the interface can show them in its own language.

The ``message`` is English (for the API and the logs); the web layer sends ``code`` and ``params``
next to it, and the interface translates by code, filling the text with the params.

The class says what kind of refusal it is, and the web layer turns the kind into the HTTP status in one
place: :class:`CodedError` is a rejected input (400), :class:`NotFoundError` something that does not exist
(404) and :class:`ConflictError` a request the state of the project refuses for now (409).
"""

from __future__ import annotations

from typing import Any


class CodedError(ValueError):
    """A rejected input (HTTP 400 at the web layer) with a code the interface can translate.

    A ``ValueError``, so code that handles bad input in general keeps working.

    Attributes:
        code: stable identifier, e.g. ``project_name_taken``.
        params: values the translated text needs, e.g. ``{"name": "Cats"}``.
    """

    def __init__(self, code: str, message: str, **params: Any) -> None:
        """Build the error.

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
