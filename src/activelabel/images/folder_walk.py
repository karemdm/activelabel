"""The walk through a folder imported by path: the folders it could not read and the data folders of the app.

Ported from the Continuous Learning (``core/folder_walk.py`` and ``data/media/image_collect.py``): a folder
that cannot be listed (no permission, a path longer than the system takes) is named instead of being left out
without a word, a data folder of the app found inside is left out with all it holds (its copies of images and
their thumbnails are never the person's images), and a big folder can be stopped while it is listed.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

from activelabel.core.workspace_lock import LOCK_FILE

#: Seconds between two reports of the images found while a folder is listed.
LISTING_EVERY = 0.5
#: The folder of the projects of a data folder of the app.
DATA_FOLDER_SUBFOLDER = "projects"
#: Files of which a data folder of the app holds at least one beside ``projects``.
DATA_FOLDER_FILES = frozenset({LOCK_FILE, "settings.json", "queue.json"})


@dataclass
class FolderWalk:
    """What a walk found besides the files.

    Attributes:
        unreadable: the folders that could not be listed, by their path inside the folder walked (``/``).
        data_folders: the data folders of the app that were left out, by their path inside the folder walked.
    """

    unreadable: list[str] = field(default_factory=list)
    data_folders: list[str] = field(default_factory=list)


def is_data_folder(subfolders: list[str], files: list[str]) -> bool:
    """Tell whether a folder is a data folder of this app (the one in use or another), by what it holds.

    Args:
        subfolders: the names of its subfolders.
        files: the names of its other entries.

    Returns:
        True when it holds the folder of the projects and one of the files of a data folder.
    """
    return DATA_FOLDER_SUBFOLDER in subfolders and not DATA_FOLDER_FILES.isdisjoint(files)


def inside_path(folder: str, root: Path) -> str:
    """Name a folder found while walking ``root`` by its path inside it.

    Args:
        folder: the folder, as the walk gave it.
        root: the folder walked.

    Returns:
        Its path inside ``root``, with ``/`` (``.`` for ``root`` itself).
    """
    return Path(os.path.relpath(folder, root)).as_posix()


def walk_files(
    root: Path,
    found: FolderWalk,
    checked: Callable[[int], None] | None = None,
    image_suffixes: frozenset[str] = frozenset(),
) -> Iterator[Path]:
    """Every file below a folder, in name order, without hidden folders, ``__MACOSX`` and app data folders.

    The walk is ``os.walk``'s (links are followed as it follows them); a folder it cannot list is named in
    ``found.unreadable`` and a data folder of the app inside (never ``root`` itself) in
    ``found.data_folders``.

    Args:
        root: the folder to walk.
        found: filled with the folders that could not be read and the data folders left out.
        checked: called before each folder with the number of image files found so far, at most every
            ``LISTING_EVERY`` seconds after the first call; it may raise to stop the walk (a cancel).
        image_suffixes: the extensions (lower case, with the dot) of the files ``checked`` counts as images.

    Yields:
        The path of each file.
    """
    told: float | None = None
    images = 0
    errors: list[OSError] = []
    for current, dirs, names in os.walk(root, onerror=errors.append):
        _note_unreadable(errors, root, found)
        if checked is not None and (told is None or time.monotonic() - told >= LISTING_EVERY):
            checked(images)
            told = time.monotonic()
        if Path(current) != root and is_data_folder(dirs, names):
            dirs[:] = []
            found.data_folders.append(inside_path(current, root))
            continue
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "__MACOSX")
        for name in sorted(names):
            images += Path(name).suffix.lower() in image_suffixes
            yield Path(current) / name
    _note_unreadable(errors, root, found)


def _note_unreadable(errors: list[OSError], root: Path, found: FolderWalk) -> None:
    """Move the folders ``os.walk`` could not list into the report of the walk.

    Args:
        errors: the errors ``os.walk`` gave so far (emptied).
        root: the folder walked.
        found: where the folders are named.
    """
    for error in errors:
        found.unreadable.append(inside_path(str(error.filename or root), root))
    errors.clear()
