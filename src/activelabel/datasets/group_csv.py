"""The CSV of the groups the person defines (#976): one row ``image,group`` per image."""

from __future__ import annotations

import csv
import io
import threading
import uuid
from collections import OrderedDict

from activelabel.core.errors import CodedError

DELIMITERS = (",", ";", "\t")
#: First cells that mark a header row (not an image).
HEADER_NAMES = {"image", "imagem", "name", "nome", "file", "arquivo", "filename", "file_name"}
MAX_CSV_ROWS = 200_000
MAX_EXAMPLES = 20  # names or groups listed in a warning
MAX_FOLDER_LEVEL = 10
MAX_UPLOADS = 8  # CSVs kept for the previews; the oldest is dropped first

_UPLOADS: OrderedDict[str, dict[str, str]] = OrderedDict()
_UPLOADS_LOCK = threading.Lock()


def parse_group_csv(text: str) -> dict[str, str]:
    """The ``image -> group`` pairs of a CSV text (``,``, ``;`` or tab; an optional header row).

    Rows without a name or a group are skipped; a name given twice keeps its last group.

    Args:
        text: the whole file (a byte order mark is ignored).

    Returns:
        Image name (as written) -> group, in file order.

    Raises:
        CodedError: ``group_csv_empty`` (no row with an image and a group) or ``group_csv_too_big``.
    """
    text = text.lstrip("﻿")
    header = next((ln for ln in text.splitlines() if ln.strip()), "")
    delimiter = max(DELIMITERS, key=lambda d: (header.count(d), d == ","))
    pairs: dict[str, str] = {}
    for n, row in enumerate(csv.reader(io.StringIO(text), delimiter=delimiter)):
        if n >= MAX_CSV_ROWS:
            raise CodedError(
                "group_csv_too_big", f"The CSV can have at most {MAX_CSV_ROWS} rows.", max=MAX_CSV_ROWS
            )
        cells = [c.strip() for c in row]
        if len(cells) < 2 or not cells[0] or not cells[1]:
            continue
        if not pairs and cells[0].lower() in HEADER_NAMES:
            continue
        pairs[cells[0]] = cells[1]
    if not pairs:
        raise CodedError("group_csv_empty", "The CSV has no row with an image and a group.")
    return pairs


def check_size(pairs: dict[str, str]) -> None:
    """Refuse more pairs than a CSV can have.

    Args:
        pairs: image name -> group.

    Raises:
        CodedError: ``group_csv_too_big``.
    """
    if len(pairs) > MAX_CSV_ROWS:
        raise CodedError(
            "group_csv_too_big", f"The CSV can have at most {MAX_CSV_ROWS} rows.", max=MAX_CSV_ROWS
        )


def keep_upload(pairs: dict[str, str]) -> str:
    """Keep the pairs of a CSV read once, so each preview sends a token instead of the file (#1775).

    Args:
        pairs: image name -> group (see :func:`parse_group_csv`).

    Returns:
        The token that names them.
    """
    token = uuid.uuid4().hex
    with _UPLOADS_LOCK:
        _UPLOADS[token] = pairs
        while len(_UPLOADS) > MAX_UPLOADS:
            _UPLOADS.popitem(last=False)
    return token


def uploaded(token: str) -> dict[str, str]:
    """The pairs of a CSV kept by :func:`keep_upload`.

    Args:
        token: the token :func:`keep_upload` returned.

    Returns:
        Image name -> group.

    Raises:
        CodedError: ``group_csv_expired`` when the server no longer has them (it restarted, or newer files
            took their place).
    """
    with _UPLOADS_LOCK:
        pairs = _UPLOADS.get(token)
    if pairs is None:
        raise CodedError("group_csv_expired", "Choose the CSV file again.")
    return pairs
