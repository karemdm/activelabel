"""Threads for race tests: start one and check it waits on a lock another thread holds."""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import Any

#: How long a thread that must be waiting on a lock is given to finish anyway (it never should).
BLOCKED_FOR = 0.3


def start(target: Callable[[], Any], errors: list[BaseException]) -> threading.Thread:
    """Run ``target`` in a daemon thread, keeping any error it raises.

    Args:
        target: The work of the thread.
        errors: Gets the error ``target`` raised, if any.

    Returns:
        The started thread.
    """
    thread = threading.Thread(target=_keep_errors, args=(target, errors), daemon=True)
    thread.start()
    return thread


def start_blocked(target: Callable[[], Any], errors: list[BaseException]) -> threading.Thread:
    """Run ``target`` in a thread and check it is still waiting after :data:`BLOCKED_FOR` seconds.

    The check holds when ``target`` waits on a lock held by the test; without the lock the thread
    finishes at once and the assertion fails.

    Args:
        target: The work of the thread.
        errors: Gets the error ``target`` raised, if any.

    Returns:
        The thread, still running.
    """
    thread = start(target, errors)
    thread.join(BLOCKED_FOR)
    assert thread.is_alive(), "the second thread did not wait for the lock"
    return thread


def _keep_errors(target: Callable[[], Any], errors: list[BaseException]) -> None:
    """Call ``target`` and keep the error it raises.

    Args:
        target: The work.
        errors: Gets the error.
    """
    try:
        target()
    except BaseException as exc:  # noqa: BLE001 - the test reads it
        errors.append(exc)


class PausesHere:
    """A stand-in that stops its caller: it sets ``reached``, then waits for ``go_on`` for ``timeout`` s."""

    def __init__(self, reached: threading.Event, go_on: threading.Event, timeout: float = 5) -> None:
        """Keep the two events.

        Args:
            reached: Set when the caller gets here.
            go_on: The caller goes on when this is set, or after ``timeout`` seconds.
            timeout: How long the caller waits at most.
        """
        self.reached, self.go_on, self.timeout = reached, go_on, timeout

    def __call__(self, *args: Any, **kwargs: Any) -> None:
        """Stop the caller until the test lets it go on.

        Args:
            *args: Ignored.
            **kwargs: Ignored.
        """
        self.reached.set()
        self.go_on.wait(self.timeout)


class PausesFirstCall:
    """Wraps ``original``: its first call, once it has run, stops its caller as :class:`PausesHere` does."""

    def __init__(
        self,
        original: Callable[..., Any],
        reached: threading.Event,
        go_on: threading.Event,
        timeout: float = 5,
    ) -> None:
        """Keep the function and the events.

        Args:
            original: The function to wrap.
            reached: Set when the first call has run ``original`` and is about to wait.
            go_on: The first caller goes on when this is set, or after ``timeout`` seconds.
            timeout: How long the first caller waits at most.
        """
        self.original, self.reached, self.go_on, self.timeout = original, reached, go_on, timeout

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        """Call ``original``; the first call then waits for the test.

        Args:
            *args: Passed to ``original``.
            **kwargs: Passed to ``original``.

        Returns:
            What ``original`` gave.
        """
        found = self.original(*args, **kwargs)
        if not self.reached.is_set():
            self.reached.set()
            self.go_on.wait(self.timeout)
        return found
