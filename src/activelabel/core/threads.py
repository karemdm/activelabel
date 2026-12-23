"""How many threads a worker on the processor uses: all but one, so the server and the screens stay fast.

A training, embedding or pre-annotation worker on the CPU would otherwise take every core (PyTorch, NumPy
and OpenMP default to all of them) and the server would answer slowly while it runs (#1910). The server
gives each worker this number in its environment (``training/environment/processes.py``); the worker applies
it before it imports torch and again with ``torch.set_num_threads`` when its device is the CPU.
"""

from __future__ import annotations

import os


def cpu_threads(cores: int | None = None) -> int:
    """The threads a worker on the processor may use.

    Args:
        cores: the threads of the machine; None asks the system.

    Returns:
        Every thread but one (at least 1).
    """
    total = max(1, cores if cores is not None else os.cpu_count() or 1)
    return max(1, total - 1)
