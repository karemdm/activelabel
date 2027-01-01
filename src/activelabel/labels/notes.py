"""Image notes: a reason to come back to an image, written while annotating (the Notes tab, #4078).

As in Continuous Learning (``data/media/image_notes.py``): a note is open until it is resolved, and can be
opened again. It belongs to the image, never changes a label nor what a model learns or measures, and is kept
apart from the labels in ``notes.json`` of the project folder::

    {"next_id": 3, "notes": [{"id": 1, "image": "<id>", "text": "<text>", "author": "you",
                              "created": "<time>", "resolved": null}]}
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json, write_json
from activelabel.labels.model import annotations_lock

FILE = "notes.json"
TEXT_MAX = 500  # characters of a note, as Continuous Learning
AUTHOR = "you"  # the app has one person; the field keeps room for a name

Note = dict[str, Any]


def notes_path(project_dir: Path) -> Path:
    """Where the notes of a project are kept.

    Args:
        project_dir: Folder of the project.

    Returns:
        The path of ``notes.json``.
    """
    return Path(project_dir) / FILE


def note_text(text: str) -> str:
    """The text of a note as it is kept: one line, trimmed, at most ``TEXT_MAX`` characters.

    Args:
        text: The text typed.

    Returns:
        The text, with line breaks turned into spaces.
    """
    return " ".join(str(text).split())[:TEXT_MAX]


def _load(project_dir: Path) -> dict[str, Any]:
    """The file of the notes as it is stored.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{next_id, notes}``; an empty list without the file.
    """
    data = read_json(notes_path(project_dir), {})
    found = data.get("notes") if isinstance(data, dict) else None
    notes = (
        [dict(n) for n in found if isinstance(n, dict) and "id" in n and "image" in n]
        if isinstance(found, list)
        else []
    )
    start = max((int(n["id"]) for n in notes), default=0) + 1
    return {
        "next_id": max(int(data.get("next_id", 1)) if isinstance(data, dict) else 1, start),
        "notes": notes,
    }


def image_notes(project_dir: Path, image_id: str) -> list[Note]:
    """The notes of one image, open and resolved, oldest first.

    Args:
        project_dir: Folder of the project.
        image_id: The image.

    Returns:
        Its notes.
    """
    return [n for n in _load(project_dir)["notes"] if n["image"] == image_id]


def open_notes(project_dir: Path, image_ids: Iterable[str]) -> list[Note]:
    """The open notes of some images (the other images of the queue).

    Args:
        project_dir: Folder of the project.
        image_ids: The images that count (the active ones).

    Returns:
        Their notes not resolved, oldest first.
    """
    kept = set(image_ids)
    return [n for n in _load(project_dir)["notes"] if n["image"] in kept and n.get("resolved") is None]


def add_note(project_dir: Path, image_id: str, text: str) -> Note | None:
    """Write a note on an image.

    Args:
        project_dir: Folder of the project.
        image_id: The image (the caller checks that it is an image of the project).
        text: The text.

    Returns:
        The note written; None when the text is empty.
    """
    clean = note_text(text)
    if not clean:
        return None
    with annotations_lock(project_dir):
        data = _load(project_dir)
        note = {
            "id": data["next_id"],
            "image": image_id,
            "text": clean,
            "author": AUTHOR,
            "created": now(),
            "resolved": None,
        }
        data["notes"].append(note)
        data["next_id"] += 1
        write_json(notes_path(project_dir), data, indent=None)
        return note


def resolve_note(project_dir: Path, note_id: int, resolved: bool) -> Note | None:
    """Resolve a note, or open it again.

    Args:
        project_dir: Folder of the project.
        note_id: The note.
        resolved: True to resolve it, False to open it again.

    Returns:
        The note as it is now; None when there is no such note.
    """
    with annotations_lock(project_dir):
        data = _load(project_dir)
        note = next((n for n in data["notes"] if int(n["id"]) == note_id), None)
        if note is None:
            return None
        if resolved != (note.get("resolved") is not None):
            note["resolved"] = now() if resolved else None
            write_json(notes_path(project_dir), data, indent=None)
        return note


def forget_images(project_dir: Path, image_ids: Iterable[str]) -> bool:
    """Drop the notes of images deleted for good, open and resolved (#4375).

    As in Continuous Learning (``data/media/image_notes.py``: ``_forget``). The next id stays where it was, so
    a note id is never given twice.

    Args:
        project_dir: Folder of the project.
        image_ids: The images deleted.

    Returns:
        True when one of them had a note.
    """
    gone = set(image_ids)
    with annotations_lock(project_dir):
        data = _load(project_dir)
        kept = [n for n in data["notes"] if n["image"] not in gone]
        if len(kept) == len(data["notes"]):
            return False
        data["notes"] = kept
        write_json(notes_path(project_dir), data, indent=None)
        return True
