"""Checks for paths and names read from stored files, so that a value written by another person stays put.

A project package comes from another person or machine: the image list, the video list and the ids in them
are joined to the project folder to read and delete files, so each such value is checked before it is used
(on import) and again where a file is read or removed (for records that were stored before the check).
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path, PurePosixPath

#: An id or a file extension used as one path component: letters, digits, ``.``, ``_`` and ``-`` only.
_NAME = re.compile(r"[A-Za-z0-9._-]{1,128}")
#: What a download file name may not hold: anything other than letters, digits, ``.``, ``_`` and ``-``.
_UNSAFE_RUN = re.compile(r"[^A-Za-z0-9._-]+")


def is_safe_name(text: object) -> bool:
    """Whether a value can be used as one component of a path (an id, a file stem or an extension).

    Args:
        text: The stored value.

    Returns:
        True for a string of letters, digits, ``.``, ``_`` and ``-`` that is not only dots.
    """
    return isinstance(text, str) and bool(_NAME.fullmatch(text)) and text.strip(".") != ""


def normalise_relative(text: object) -> str | None:
    """A stored relative path in its plain form, or None when it could point outside its folder.

    Args:
        text: The stored value, with forward or back slashes between the parts.

    Returns:
        The parts joined with ``/`` (without ``.`` and empty parts), or None for a value that is not a string,
        is empty, starts at a root or a drive, or has a ``..`` part.
    """
    if not isinstance(text, str):
        return None
    plain = text.replace("\\", "/")
    parts = [p for p in plain.split("/") if p not in ("", ".")]
    if not parts or plain.startswith("/") or ":" in plain or ".." in parts:
        return None
    return PurePosixPath(*parts).as_posix()


def inside(folder: Path, relative: str) -> Path | None:
    """The file a stored relative path names, only when it stays inside a folder.

    The check is on the text (no disk access, it runs for every image of a big project): a path with no
    root, no drive and no ``..`` part cannot leave the folder, and an imported package never holds a link.

    Args:
        folder: The folder the path is relative to.
        relative: The stored path.

    Returns:
        ``folder / relative``, or None when the path could point outside ``folder``.
    """
    plain = normalise_relative(relative)
    return None if plain is None else folder / plain


def download_label(name: str) -> str:
    """A project name as the start of a download file name: accents dropped, other symbols as hyphens.

    Args:
        name: The name typed by the user, for example ``Inspeção de peças``.

    Returns:
        Letters, digits, ``.``, ``_`` and ``-`` only (``Inspecao-de-pecas``), or ``project`` when
        nothing is left.
    """
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii")
    return _UNSAFE_RUN.sub("-", plain).strip("-") or "project"
