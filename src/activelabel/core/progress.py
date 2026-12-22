"""Progress reporting shared by the jobs that count what they have done."""

from __future__ import annotations


def ignore_progress(done: int, total: int) -> None:
    """Progress reporter that ignores what it is told (no one is watching).

    Args:
        done: items handled so far.
        total: items in all.
    """
