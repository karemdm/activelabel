"""The threads a worker on the CPU may use, as the server gave them (#1910).

The server puts the number in the worker's environment (:data:`THREADS_VAR`, ``processes.thread_env``) next to
``OMP_NUM_THREADS`` and the like, which the numeric libraries read when they load. :func:`limit_threads` gives
the same number to ``torch.set_num_threads`` once the worker knows its device.

Standalone like the workers: only the standard library, so the server imports it without torch too.
"""

from __future__ import annotations

import os
from typing import Any

#: Environment variable with the threads a worker on the CPU may use (set by the server).
THREADS_VAR = "ACTIVELABEL_CPU_THREADS"


def limit_threads(torch: Any, device: str) -> None:
    """Cap the threads of torch to the number the server gave, when the worker runs on the CPU.

    A worker on a GPU is left as it is, and so is one run by hand (no number given). The cap never raises the
    threads above what torch picked by itself.

    Args:
        torch: the torch module.
        device: the device the worker runs on.
    """
    if device != "cpu":
        return
    try:
        count = int(os.environ.get(THREADS_VAR, "0"))
    except ValueError:
        return
    if count > 0:
        torch.set_num_threads(min(count, torch.get_num_threads()))  # never more than torch would use
