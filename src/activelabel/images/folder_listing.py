"""The folders a person may browse to import by path: only those inside ``ACTIVELABEL_IMPORT_ROOT``."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from activelabel.images.ingest import check_folder

MAX_FOLDERS = 1000  # more sub-folders than this are not listed (the path can still be typed)


def _inside(folder: Path, root: Path) -> bool:
    """Whether a folder, once its links are followed, is the root or inside it.

    Args:
        folder: the folder to test.
        root: the resolved import root.

    Returns:
        False for a link or a Windows junction that leads out of the root (or cannot be read).
    """
    try:
        real = folder.resolve()
    except OSError:
        return False
    return real == root or root in real.parents


def list_folders(path: Path | None, import_root: Path | None) -> dict[str, Any]:
    """The sub-folders of a folder inside the import root, to browse before importing it.

    Args:
        path: the folder to list; None for the import root itself.
        import_root: allowed root (``ACTIVELABEL_IMPORT_ROOT``); None means importing by path is off.

    Returns:
        ``enabled`` False when importing by path is off. Otherwise ``root``, ``path`` (the folder listed,
        resolved), ``parent`` (None at the root, so the browser never goes above it), ``folders`` (``name``
        and ``path`` of each, hidden ones and links that leave the root left out, sorted by name) and
        ``truncated`` (more than ``MAX_FOLDERS`` exist).

    Raises:
        CodedError: the path is not a folder inside the root (``import_folder_outside_root`` or
            ``import_not_a_folder``).
    """
    if import_root is None:
        return {
            "enabled": False,
            "root": None,
            "path": None,
            "parent": None,
            "folders": [],
            "truncated": False,
        }
    root = import_root.resolve()
    target = check_folder(path if path is not None else root, root)
    folders: list[dict[str, str]] = []
    truncated = False
    try:
        children = sorted(os.scandir(target), key=lambda entry: entry.name.lower())
    except OSError:
        children = []
    for entry in children:
        if entry.name.startswith(".") or entry.name == "__MACOSX":
            continue
        child = Path(entry.path)
        if not child.is_dir() or not _inside(child, root):
            continue
        if len(folders) >= MAX_FOLDERS:
            truncated = True
            break
        folders.append({"name": entry.name, "path": str(child.resolve())})
    return {
        "enabled": True,
        "root": str(root),
        "path": str(target),
        "parent": None if target == root else str(target.parent),
        "folders": folders,
        "truncated": truncated,
    }
