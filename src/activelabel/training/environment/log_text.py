r"""Clean text for the log of a process: no terminal codes, one line per event, last bar per epoch (#2640).

A worker prints its JSON events on stdout and its progress bars (tqdm) on stderr, both into the same pipe. The
bars color their text (``ESC[34m``), erase the line (``ESC[K``) and redraw it with ``\\r``; the next
event may end up glued after the last redraw. :func:`split_line` turns such an output line into clean
pieces and :class:`BarLog` keeps, of a run of redraws, only the last one.
"""

from __future__ import annotations

import re
from typing import IO, Protocol

#: Terminal control sequences (colors, erase line, cursor moves).
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
#: Start of a JSON event (``{"event": ...``) that may be glued after other text.
EVENT_START = re.compile(r'\{\s*"event"\s*:')
#: A progress bar line: a percentage with its bar, a counter with its rate, or a percentage alone (the
#: download progress of ``torch.hub``, redrawn with ``\r``: one line per step in the pipe).
BAR = re.compile(r"\d+%\||\d+/\d+\s.*\b(?:it/s|s/it)\b|^\s*\d+(?:\.\d+)?%\s*$")


class LogSink(Protocol):
    """What a line handler needs of the log: write a text and flush it."""

    def write(self, text: str, /) -> object:
        """Write a text.

        Args:
            text: what to write.

        Returns:
            What the stream returns (the number of characters for a file).
        """

    def flush(self) -> None:
        """Flush what was written."""


def split_line(raw: str) -> list[str]:
    """The clean pieces of one output line: no terminal codes, redraws reduced to the last, events apart.

    Args:
        raw: the line without its line break.

    Returns:
        The non-empty pieces, in order: text lines and JSON events each on their own.
    """
    pieces: list[str] = []
    text = ANSI.sub("", raw).split("\r")
    for part in [p for p in text if p.strip()][-1:]:  # a bar redrawn with \r: only its last state counts
        match = EVENT_START.search(part)
        if match and match.start() > 0:
            pieces.append(part[: match.start()].strip())
            part = part[match.start() :]
        pieces.append(part.strip())
    return [p for p in pieces if p]


class BarLog:
    """A log file that keeps, of consecutive progress bar lines, only the last one."""

    def __init__(self, file: IO[str]) -> None:
        """Wrap an open log file.

        Args:
            file: the log, open for writing.
        """
        self._file = file
        self._bar = ""

    def write(self, text: str) -> int:
        """Write a text; a progress bar line is held until another text comes (then it is replaced).

        Args:
            text: what to write (lines with their line break).

        Returns:
            The number of characters given.
        """
        if BAR.search(text) and text.count("\n") <= 1:
            self._bar = text
            return len(text)
        self._release()
        return self._file.write(text)

    def flush(self) -> None:
        """Flush the file (a held bar line stays held)."""
        self._file.flush()

    def finish(self) -> None:
        """Write the held bar line, if any (the process ended)."""
        self._release()
        self._file.flush()

    def _release(self) -> None:
        """Write the held bar line."""
        if self._bar:
            self._file.write(self._bar)
            self._bar = ""
