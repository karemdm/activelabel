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
