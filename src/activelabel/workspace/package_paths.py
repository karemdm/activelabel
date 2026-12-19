"""Check the paths a project package stores in its lists before the project joins the workspace (#1657).

The image list (``images.json``) and the video list (``videos.json``) of a package were written by whoever
made the zip. Each image ``file`` and each image or video id is later joined to the project folder to read,
serve and delete files, so a ``..`` part, a root, a drive or a separator in an id would reach any file of the
machine. The import refuses such a package (``package_path_unsafe``) and stores every image path in its plain
form (``images/<id>.jpg``, with ``/`` between the parts).

The weights of its saved models (and any other ``.pt`` file) were written by that person too: a file that asks
to run code when it is opened is refused as well (``model_weights_unsafe``, #1658).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.checkpoint_scan import check_weights
from activelabel.core.errors import CodedError
from activelabel.core.safe_paths import is_safe_name, normalise_relative
from activelabel.core.storage import read_json, write_json

IMAGES_FILE = "images.json"
VIDEOS_FILE = "videos.json"


def _unsafe(list_name: str, value: object) -> CodedError:
    """The refusal of a package for one stored value.

    Args:
        list_name: The file of the package that holds it.
        value: The value.

    Returns:
        A ``package_path_unsafe`` error naming the file and the value.
    """
    name = f"{list_name}: {str(value)[:100]}"
    return CodedError("package_path_unsafe", f"Unsafe path in the package: {name}", name=name)


def _items(folder: Path, list_name: str) -> list[dict[str, Any]]:
    """The items of a list of the unpacked project.

    Args:
        folder: The unpacked project folder.
        list_name: The file of the list.

    Returns:
        The items (an empty list when the file is missing).

    Raises:
        CodedError: ``package_invalid`` when the file is not a list of objects.
    """
    data = read_json(folder / list_name, [])
    if not isinstance(data, list) or not all(isinstance(item, dict) for item in data):
        raise CodedError("package_invalid", f"The package has no readable {list_name}.", file=list_name)
    return data


def check_images(folder: Path) -> None:
    """Refuse unsafe image paths and ids, and store each path in its plain form.

    Args:
        folder: The unpacked project folder.

    Raises:
        CodedError: ``package_path_unsafe`` for an id that is not a plain name or a ``file`` that is absolute,
            has a drive or a ``..`` part; ``package_invalid`` for a list that is not readable.
    """
    images = _items(folder, IMAGES_FILE)
    for item in images:
        if not is_safe_name(item.get("id")):
            raise _unsafe(IMAGES_FILE, item.get("id"))
        plain = normalise_relative(item.get("file"))
        if plain is None:
            raise _unsafe(IMAGES_FILE, item.get("file"))
        item["file"] = plain
    if images:
        write_json(folder / IMAGES_FILE, images, indent=None)  # long list: compact, as the manifest writes it


def check_videos(folder: Path) -> None:
    """Refuse a video whose id or extension could name a file outside the videos folder.

    Args:
        folder: The unpacked project folder.

    Raises:
        CodedError: ``package_path_unsafe`` for an unsafe id or extension; ``package_invalid`` for a list that
            is not readable.
    """
    for item in _items(folder, VIDEOS_FILE):
        ext = item.get("ext", ".mp4")
        if not is_safe_name(item.get("id")) or not isinstance(ext, str) or not ext.startswith("."):
            raise _unsafe(VIDEOS_FILE, item.get("id"))
        if not is_safe_name(f"{item['id']}{ext}"):
            raise _unsafe(VIDEOS_FILE, f"{item['id']}{ext}")


def check_weights_files(folder: Path) -> None:
    """Refuse model weights that ask to run code (see :mod:`activelabel.core.checkpoint_scan`).

    Args:
        folder: The unpacked project folder.

    Raises:
        CodedError: ``model_weights_unsafe`` naming the first such file.
    """
    for path in sorted(folder.rglob("*.pt")):
        check_weights(path, path.relative_to(folder).as_posix())


def check_stored_paths(folder: Path) -> None:
    """Check the image and video lists and the model weights of an unpacked package (see the module docs).

    Args:
        folder: The unpacked and migrated project folder.

    Raises:
        CodedError: ``package_path_unsafe``, ``package_invalid`` or ``model_weights_unsafe``; the folder is
            then dropped by the import.
    """
    check_images(folder)
    check_videos(folder)
    check_weights_files(folder)
