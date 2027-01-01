"""The server log: a rotating file in the workspace and an access log without the polling (#849).

The server writes the messages of ActiveLabel (``activelabel.*``, from INFO), the errors of uvicorn (with
the traceback of an unexpected error) and the access log to ``<workspace>/logs/activelabel.log``, so they
are still there after the console window is closed. The file turns over at :data:`MAX_BYTES`, keeping
:data:`BACKUPS` older files. The access log keeps only the requests that change data and the answers with an
error: the interface asks for the queue, the curation and the training every second or two, and those lines
would hide the rest.
"""

from __future__ import annotations

import copy
import logging
import re
from logging.handlers import RotatingFileHandler
from pathlib import Path

#: Folder of the log inside the workspace.
LOG_DIR = "logs"
#: Name of the current log file (the older ones end in ``.1``, ``.2``...).
LOG_FILE = "activelabel.log"
#: Size at which the file turns over.
MAX_BYTES = 5 * 1024 * 1024
#: Older files kept besides the current one.
BACKUPS = 4
#: Loggers written to the file.
LOGGERS = ("activelabel", "uvicorn.error", "uvicorn.access")
#: Methods whose requests stay in the access log whatever the answer.
CHANGING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"
# Line breaks and every other control character (C0, DEL, C1, line and paragraph separators).
CONTROL = re.compile("[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def escape_controls(text: str) -> str:
    """Write every control character of a text as an escape sequence, so it stays on one line.

    Args:
        text: The text.

    Returns:
        The text with no control character.
    """
    return CONTROL.sub(lambda match: match.group().encode("unicode_escape").decode("ascii"), text)


class SafeFormatter(logging.Formatter):
    """Format a record as one line: a line break or control character in a logged value is escaped.

    A value typed by the person or read from a file cannot end the line and forge another. The traceback that
    follows a line is written as it is. Ported from the Continuous Learning ``core/logs.py``.
    """

    def formatMessage(self, record: logging.LogRecord) -> str:  # noqa: N802
        """Format the line of a record with its message and fields escaped.

        Args:
            record: The record.

        Returns:
            The line.
        """
        safe = copy.copy(record)
        for field in ("message", "name", "levelname"):
            value = getattr(safe, field, None)
            if isinstance(value, str):
                setattr(safe, field, escape_controls(value))
        return super().formatMessage(safe)


def log_path(workspace: Path | str) -> Path:
    """Where the server log of a workspace is.

    Args:
        workspace: Folder of the app's data.

    Returns:
        ``<workspace>/logs/activelabel.log`` (it may not exist yet).
    """
    return Path(workspace) / LOG_DIR / LOG_FILE


class QuietAccess(logging.Filter):
    """Keep in the access log only the requests that change data and the answers with an error."""

    def filter(self, record: logging.LogRecord) -> bool:
        """Whether an access line is kept.

        Args:
            record: A line of ``uvicorn.access``; its arguments are ``(client, method, path, http, status)``.

        Returns:
            ``True`` for a method of :data:`CHANGING_METHODS` or a status of 400 or more, and for a line of
            another shape (it is not an access line, so it is not dropped).
        """
        args = record.args
        if not isinstance(args, tuple) or len(args) != 5:
            return True
        method, status = args[1], args[4]
        if not isinstance(status, int):
            return True
        return str(method).upper() in CHANGING_METHODS or status >= 400


def install(workspace: Path | str) -> RotatingFileHandler:
    """Start writing the server log of a workspace and quiet the access log.

    Args:
        workspace: Folder of the app's data.

    Returns:
        The file handler, to give to :func:`uninstall` when the server stops.
    """
    path = log_path(workspace)
    path.parent.mkdir(parents=True, exist_ok=True)
    handler = RotatingFileHandler(path, maxBytes=MAX_BYTES, backupCount=BACKUPS, encoding="utf-8", delay=True)
    handler.setFormatter(SafeFormatter(_FORMAT))
    handler.setLevel(logging.INFO)
    for name in LOGGERS:
        logging.getLogger(name).addHandler(handler)
    own = logging.getLogger("activelabel")
    if own.getEffectiveLevel() > logging.INFO:
        own.setLevel(logging.INFO)
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, QuietAccess) for f in access.filters):
        access.addFilter(QuietAccess())
    return handler


def uninstall(handler: logging.Handler) -> None:
    """Stop writing the server log and close its file (the access log stays quiet).

    Args:
        handler: The handler :func:`install` returned.
    """
    for name in LOGGERS:
        logging.getLogger(name).removeHandler(handler)
    handler.close()
