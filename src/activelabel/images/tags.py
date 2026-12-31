"""Tags of the images of a project, brought back from FiftyOne (``<project>/tags.json``).

Format::

    {"images": {"<image id>": ["blurry", "check"], ...}}

An image without tags is not listed. The tags of the labels themselves are kept with each label in
``annotations.json`` (``Label.tags``). The tags ActiveLabel uses itself in FiftyOne (``excluded``, and
``exclude``, which asks for an exclusion) are never stored here.
"""

from __future__ import annotations

import threading
from pathlib import Path

from activelabel.core.storage import read_json, write_json

TAGS_FILE = "tags.json"
SYSTEM_TAGS = frozenset({"excluded", "exclude"})  # tags with a meaning of their own in FiftyOne
_lock = threading.RLock()


def image_tags(tags: list[str] | tuple[str, ...]) -> list[str]:
    """The tags worth keeping: not empty, not a system tag, each once, in their order.

    Args:
        tags: tags as FiftyOne or the person gives them.

    Returns:
        The cleaned list.
    """
    out: list[str] = []
    for tag in tags:
        name = str(tag).strip()
        if name and name not in SYSTEM_TAGS and name not in out:
            out.append(name)
    return out


def load_tags(project_dir: Path) -> dict[str, list[str]]:
    """The tags of every image that has some.

    Args:
        project_dir: the project folder.

    Returns:
        Tags by image id (an empty dict when the file does not exist or holds something else; a file that
        is not JSON raises :class:`~activelabel.core.storage.DamagedFile`, like every data file).
    """
    data = read_json(project_dir / TAGS_FILE, {})
    images = data.get("images") if isinstance(data, dict) else None
    if not isinstance(images, dict):
        return {}
    return {k: [str(t) for t in v] for k, v in images.items() if isinstance(v, list) and v}


def set_tags(project_dir: Path, tags: dict[str, list[str]]) -> int:
    """Replace the tags of some images (an empty list removes them); the other images keep theirs.

    Args:
        project_dir: the project folder.
        tags: the new tags by image id.

    Returns:
        How many images got other tags than they had.
    """
    with _lock:
        current = load_tags(project_dir)
        changed = 0
        for image_id, values in tags.items():
            cleaned = image_tags(values)
            if cleaned != current.get(image_id, []):
                changed += 1
            if cleaned:
                current[image_id] = cleaned
            else:
                current.pop(image_id, None)
        if changed:
            write_json(project_dir / TAGS_FILE, {"images": current})
    return changed


def add_tag(project_dir: Path, image_ids: list[str], tag: str) -> int:
    """Add one tag to some images; their other tags stay.

    Args:
        project_dir: the project folder.
        image_ids: the images to tag.
        tag: the tag (cleaned as :func:`image_tags` does).

    Returns:
        How many images got the tag (the ones that had it already are not counted).

    Raises:
        ValueError: the tag is empty, a system tag or has a comma (the image list filters by a comma list).
    """
    cleaned = image_tags([tag])
    if not cleaned or "," in cleaned[0]:
        raise ValueError(tag)
    with _lock:
        current = load_tags(project_dir)
        return set_tags(project_dir, {i: [*current.get(i, []), cleaned[0]] for i in dict.fromkeys(image_ids)})


def remove_tag(project_dir: Path, image_ids: list[str], tag: str) -> int:
    """Take one tag off some images; their other tags stay.

    Args:
        project_dir: the project folder.
        image_ids: the images to untag.
        tag: the tag to remove (compared as :func:`image_tags` cleans it).

    Returns:
        How many images had the tag and lost it.
    """
    cleaned = image_tags([tag])
    if not cleaned:
        return 0
    with _lock:
        current = load_tags(project_dir)
        wanted = {
            i: [t for t in current[i] if t != cleaned[0]] for i in dict.fromkeys(image_ids) if i in current
        }
        return set_tags(project_dir, wanted)


def forget_images(project_dir: Path, image_ids: list[str] | set[str]) -> None:
    """Remove the tags of deleted images.

    Args:
        project_dir: the project folder.
        image_ids: the images deleted.
    """
    set_tags(project_dir, dict.fromkeys(image_ids, []))


def rename_tag(project_dir: Path, tag: str, to: str) -> int:
    """Rename a tag on every image of the project; renaming it onto a tag an image has already joins the two.

    Args:
        project_dir: the project folder.
        tag: the tag to rename.
        to: its new name (cleaned as :func:`image_tags` does).

    Returns:
        How many images have the tag renamed.

    Raises:
        ValueError: the new name is empty, a system tag or has a comma.
    """
    old = image_tags([tag])
    new = image_tags([to])
    if not new or "," in new[0]:
        raise ValueError(to)
    if not old or old[0] == new[0]:
        return 0
    with _lock:
        current = load_tags(project_dir)
        wanted = {
            i: [new[0] if t == old[0] else t for t in tags] for i, tags in current.items() if old[0] in tags
        }
        set_tags(project_dir, wanted)
    return len(wanted)


def tags_of(project_dir: Path, image_ids: list[str]) -> dict[str, list[str]]:
    """The tags of some images.

    Args:
        project_dir: the project folder.
        image_ids: the images.

    Returns:
        Tags by image id, only for the images that have some.
    """
    current = load_tags(project_dir)
    return {i: current[i] for i in dict.fromkeys(image_ids) if i in current}
