"""Image marks: "Checked" (a second look at the label of an image, the pass Check labels, #4077).

As in Continuous Learning (``data/media/image_marks.py``). A mark is not a label: it never changes what a
model learns or measures, and no reader that learns, measures or counts the labels reads it. A check keeps the
revision the labels of the image had when they were checked (:func:`truth_revision`: the labels a person
made or confirmed, so a new suggestion does not take the check off); any change to those labels makes the
image read as not checked from then on, and the next write drops the old entry. The marks are kept apart from
``annotations.json`` in ``marks.json`` of the project folder, so the labels, their revision and the exports
stay as they were::

    {"checked": {"<image id>": {"rev": "<revision>", "at": "<time>"}},
     "flags": {"<image id>": {"note": "<text>", "at": "<time>"}},
     "geometry_ignored": {"<image id>": [{"kind": "<kind>", "shape": [...], "at": "<time>"}]}}

The flags ("look at this image again", #4078) are in ``labels.flags``, the geometry findings ignored on the
strip of the annotator (#4079) in ``labels.geometry_ignores``.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from activelabel.core.storage import now, read_json, write_json
from activelabel.labels.model import Label, annotations_lock, is_preannotation, revision

FILE = "marks.json"
PARTS = ("checked", "flags", "geometry_ignored")  # the checks (#4077), the flags (#4078), the ignores (#4079)

Check = dict[str, str]


def marks_path(project_dir: Path) -> Path:
    """Where the marks of a project are kept.

    Args:
        project_dir: Folder of the project.

    Returns:
        The path of ``marks.json``.
    """
    return Path(project_dir) / FILE


def truth_revision(labels: list[Label]) -> str:
    """The revision of the labels a check is of: those a person made or confirmed (no suggestion).

    Args:
        labels: The labels of the image, in their stored order.

    Returns:
        :func:`activelabel.labels.model.revision` of the labels that are not pre-annotations.
    """
    return revision([lb for lb in labels if not is_preannotation(lb)])


def labeled(labels: list[Label] | None) -> bool:
    """Whether an image has a label to check: labels a person made or confirmed, or none after a review.

    Args:
        labels: The labels of the image, or None when it was never annotated.

    Returns:
        True when it has a label that is not a suggestion, or was reviewed as having no object.
    """
    if labels is None:
        return False
    return not labels or any(not is_preannotation(lb) for lb in labels)


def load_checks(project_dir: Path) -> dict[str, Check]:
    """Every check stored, current or not.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{image id: {rev, at}}``; empty for a project without the file.
    """
    data = read_json(marks_path(project_dir), {})
    checked = data.get("checked") if isinstance(data, dict) else None
    if not isinstance(checked, dict):
        return {}
    return {
        str(k): {"rev": str(v["rev"]), "at": str(v["at"])}
        for k, v in checked.items()
        if isinstance(v, dict) and "rev" in v and "at" in v
    }


def current_checks(found: Mapping[str, Check], images: Mapping[str, list[Label]]) -> dict[str, Check]:
    """Keep the checks whose labels have not changed since.

    Args:
        found: The checks, by image id.
        images: The labels of each annotated image of the project.

    Returns:
        The checks of the images still labeled with the revision they were checked at.
    """
    return {
        image: check
        for image, check in found.items()
        if labeled(images.get(image)) and truth_revision(images[image]) == check["rev"]
    }


def checked_at(project_dir: Path, images: Mapping[str, list[Label]]) -> dict[str, str]:
    """When each image whose labels are checked (and have not changed since) was checked.

    Args:
        project_dir: Folder of the project.
        images: The labels of each annotated image of the project.

    Returns:
        ``{image id: time}``.
    """
    return {image: check["at"] for image, check in current_checks(load_checks(project_dir), images).items()}


def not_checked(project_dir: Path, images: Mapping[str, list[Label]], kept: Iterable[str]) -> int:
    """How many labeled images still wait for a check (the Summary of Annotate, "Not checked yet").

    Args:
        project_dir: Folder of the project.
        images: The labels of each annotated image of the project.
        kept: The images that count (the active ones, not in progress).

    Returns:
        The labeled images among ``kept`` without a current check.
    """
    done = checked_at(project_dir, images)
    return sum(1 for image in kept if labeled(images.get(image)) and image not in done)


def save_part(project_dir: Path, key: str, value: Mapping[str, Any]) -> None:
    """Write one kind of mark (one of ``PARTS``), keeping the others.

    The file goes when no mark is left. Call it under :func:`activelabel.labels.model.annotations_lock`.

    Args:
        project_dir: Folder of the project.
        key: The kind of mark.
        value: Its marks, by image id.
    """
    path = marks_path(project_dir)
    data = read_json(path, {})
    kept = {k: v for k, v in data.items() if k in PARTS and k != key and v} if isinstance(data, dict) else {}
    if value:
        kept[key] = dict(value)
    if not kept:
        path.unlink(missing_ok=True)
        return
    write_json(path, kept, indent=None)


def _save(project_dir: Path, checks: Mapping[str, Check]) -> None:
    """Write the checks, keeping the flags.

    Args:
        project_dir: Folder of the project.
        checks: The checks to keep.
    """
    save_part(project_dir, "checked", checks)


def check(project_dir: Path, image_ids: Iterable[str], images: Mapping[str, list[Label]]) -> dict[str, str]:
    """Mark the labels of images as checked; an image without a label is left alone.

    Args:
        project_dir: Folder of the project.
        image_ids: The images.
        images: The labels of each annotated image of the project (read under the annotations lock).

    Returns:
        ``{image id: time}`` of the images checked now (one already checked at its revision keeps its time).
    """
    at = now()
    with annotations_lock(project_dir):
        kept = current_checks(load_checks(project_dir), images)
        added = {i: at for i in dict.fromkeys(image_ids) if labeled(images.get(i)) and i not in kept}
        for image in added:
            kept[image] = {"rev": truth_revision(images[image]), "at": at}
        _save(project_dir, kept)
        return added


def uncheck(project_dir: Path, image_ids: Iterable[str]) -> list[str]:
    """Take the check off the labels of images (the Undo of a check).

    Args:
        project_dir: Folder of the project.
        image_ids: The images; one without a check is ignored.

    Returns:
        The ids that had a check (even one whose labels changed since).
    """
    with annotations_lock(project_dir):
        found = load_checks(project_dir)
        removed = [i for i in dict.fromkeys(image_ids) if i in found]
        for image in removed:
            del found[image]
        if removed:
            _save(project_dir, found)
        return removed


def item_marks(checks: Mapping[str, Check], image_id: str, labels: list[Label] | None) -> dict[str, Any]:
    """The marks an item of the image list carries.

    Args:
        checks: Every check stored (:func:`load_checks`).
        image_id: The image.
        labels: Its labels, or None when it was never annotated.

    Returns:
        ``{"checked_at": time}`` while its labels are checked and unchanged; else empty.
    """
    found = checks.get(image_id)
    if found is None or not labeled(labels) or truth_revision(labels or []) != found["rev"]:
        return {}
    return {"checked_at": found["at"]}


def forget_images(project_dir: Path, image_ids: Iterable[str]) -> bool:
    """Drop every mark of images deleted for good: their checks, flags and ignored findings (#4375).

    As in Continuous Learning (``data/media/image_marks.py``: ``_forget``). The id of an image is the hash of
    its file, so a mark left behind would come back when the same file is imported again.

    Args:
        project_dir: Folder of the project.
        image_ids: The images deleted.

    Returns:
        True when one of them had a mark.
    """
    gone = set(image_ids)
    with annotations_lock(project_dir):
        data = read_json(marks_path(project_dir), {})
        if not isinstance(data, dict):
            return False
        changed = False
        for key in PARTS:
            part = data.get(key)
            if isinstance(part, dict) and gone & part.keys():
                save_part(project_dir, key, {k: v for k, v in part.items() if k not in gone})
                changed = True
        return changed
