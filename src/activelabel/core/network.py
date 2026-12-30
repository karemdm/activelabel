"""Which addresses reach beyond this computer: the server and the batch commands agree on it (#903)."""

from __future__ import annotations

#: The addresses only this computer reaches.
LOOPBACK = frozenset({"127.0.0.1", "localhost", "::1"})


def needs_token(host: str) -> bool:
    """Whether a listening address reaches beyond this computer.

    Args:
        host: The ``--host`` of ``serve``, or the host of the address a batch command calls.

    Returns:
        False for ``127.0.0.1``, ``localhost`` and ``::1`` (any case, with or without brackets), True for any
        other address (``0.0.0.0``, a network card, a host name).
    """
    return host.strip().strip("[]").lower() not in LOOPBACK
