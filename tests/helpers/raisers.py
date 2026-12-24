"""Stand-ins that fail when called, for tests that check how the code reacts to a broken dependency."""

from __future__ import annotations

from typing import Any


class Raises:
    """A callable that raises ``error`` whatever it is called with."""

    def __init__(self, error: BaseException) -> None:
        """Keep the error to raise.

        Args:
            error: The exception instance raised by every call.
        """
        self.error = error

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        """Raise the error.

        Args:
            *args: Ignored.
            **kwargs: Ignored.

        Raises:
            BaseException: Always, the one given to the constructor.
        """
        raise self.error
