"""Image flags: "look at this image again" (Flag for review, #4078), kept in ``marks.json`` beside the checks.

As in Continuous Learning (``data/media/image_marks.py``, the flags): a flag belongs to the image, not to its
labels, so it stays when the labels change; it carries an optional one-line note and when it was set. Like a
check, it never changes what a model learns or measures.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json
from activelabel.labels.marks import marks_path, save_part
from activelabel.labels.model import annotations_lock

NOTE_MAX = 200  # characters of the note of a flag, as Continuous Learning

Flag = dict[str, str]


def clean_note(text: str) -> str:
    """The note of a flag as it is kept: one line, trimmed, at most ``NOTE_MAX`` characters.

    Args:
        text: The note typed.

    Returns:
        The note, with line breaks turned into spaces.
    """
    return " ".join(str(text).split())[:NOTE_MAX]


def load_flags(project_dir: Path) -> dict[str, Flag]:
    """Every flag of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image id: {note, at}}``; empty without the file.
    """
    data = read_json(marks_path(project_dir), {})
    found = data.get("flags") if isinstance(data, dict) else None
    if not isinstance(found, dict):
        return {}
    return {
        str(k): {"note": str(v.get("note", "")), "at": str(v["at"])}
        for k, v in found.items()
        if isinstance(v, dict) and "at" in v
    }


def flag(project_dir: Path, image_ids: Iterable[str], note: str = "") -> dict[str, Flag]:
    """Flag images, or change the note of images already flagged (they keep the time of the flag).

    Args:
        project_dir: Folder of the project.
        image_ids: The images (the caller keeps only the images of the project).
        note: The note (empty for none).

    Returns:
        ``{image id: {note, at}}`` of the images flagged now or whose note changed.
    """
    text = clean_note(note)
    at = now()
    with annotations_lock(project_dir):
        found = load_flags(project_dir)
        changed = {}
        for image in dict.fromkeys(image_ids):
            before = found.get(image)
            if before is not None and before["note"] == text:
                continue
            changed[image] = found[image] = {"note": text, "at": at if before is None else before["at"]}
        if changed:
            save_part(project_dir, "flags", found)
        return changed


def unflag(project_dir: Path, image_ids: Iterable[str]) -> list[str]:
    """Take the flag off images.

    Args:
        project_dir: Folder of the project.
        image_ids: The images; one without a flag is ignored.

    Returns:
        The ids that had a flag.
    """
    with annotations_lock(project_dir):
        found = load_flags(project_dir)
        removed = [image for image in dict.fromkeys(image_ids) if image in found]
        for image in removed:
            del found[image]
        if removed:
            save_part(project_dir, "flags", found)
        return removed


def item_flag(flags: Mapping[str, Flag], image_id: str) -> dict[str, Any]:
    """The flag an item of the image list carries.

    Args:
        flags: Every flag (:func:`load_flags`).
        image_id: The image.

    Returns:
        ``{"flag": {note, at}}`` when the image is flagged; else empty.
    """
    found = flags.get(image_id)
    return {"flag": dict(found)} if found else {}
