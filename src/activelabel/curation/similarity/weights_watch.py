"""How much of the weights of a network is downloaded while the worker of the map downloads them (#3229).

The worker downloads into the weights cache (:func:`activelabel.training.environment.weights_cache.cache_dir`)
and says nothing until it reads the first image, so the job measures the growth of the cache folder: a
torchvision or Hugging Face download writes its partial file there. The state of the map then carries the
bytes read (``done``) and the size the model is known to have (``total``), and the screen shows a percentage.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from pathlib import Path

#: Seconds between two readings of the cache folder.
EVERY = 1.0
MB = 1_000_000


def folder_bytes(folder: Path) -> int:
    """The bytes of every file under a folder (a file that goes away meanwhile counts 0).

    Args:
        folder: The folder (it may not exist).

    Returns:
        The total size in bytes.
    """
    total = 0
    if not folder.is_dir():
        return 0
    for path in folder.rglob("*"):
        try:
            if path.is_file():
                total += path.stat().st_size
        except OSError:
            continue
    return total


class WeightsWatch:
    """Reports the growth of the weights cache while the worker downloads, from a thread of its own."""

    def __init__(self, folder: Path, size_mb: int, report: Callable[[int, int], None]) -> None:
        """Prepare the watch (it starts with :meth:`start`).

        Args:
            folder: The weights cache folder.
            size_mb: The download size the model is known to have, in MB.
            report: Called with ``(bytes downloaded so far, expected bytes)`` every :data:`EVERY` seconds.
        """
        self._folder = folder
        self._total = max(1, size_mb) * MB
        self._report = report
        self._stop = threading.Event()
        self._before = folder_bytes(folder)
        self._thread = threading.Thread(target=self._run, name="activelabel-weights-watch", daemon=True)

    def start(self) -> None:
        """Start reading the folder."""
        self._thread.start()

    def stop(self) -> None:
        """Stop reading the folder and wait for the thread."""
        self._stop.set()
        self._thread.join(EVERY * 5)

    def _run(self) -> None:
        """Report the bytes downloaded, never more than the expected size, until stopped."""
        while not self._stop.wait(EVERY):
            grown = max(0, folder_bytes(self._folder) - self._before)
            self._report(min(grown, self._total), self._total)
