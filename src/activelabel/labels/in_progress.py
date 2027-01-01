"""The images being annotated: shapes drawn in the annotator, not yet marked complete (#3563).

The first shape saved in the annotator leaves the image "in progress"; it becomes complete only when the
person says so (Ctrl+Enter or Finish), as in Continuous Learning. The images in progress are kept in
``in_progress.json`` in the project folder (``{"images": [id, ...]}``). Every image that is not listed is
complete, so labels written by an import, a sync or a review are complete as before.
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

from activelabel.core.storage import read_json, write_json
from activelabel.labels.model import Label, is_preannotation

FILE = "in_progress.json"


def in_progress_path(project_dir: Path) -> Path:
    """Where the images in progress of a project are kept.

    Args:
        project_dir: Folder of the project.

    Returns:
        The path of ``in_progress.json``.
    """
    return Path(project_dir) / FILE


def load_in_progress(project_dir: Path) -> set[str]:
    """The ids of the images marked in progress (some may have no labels now: see :func:`is_in_progress`).

    Args:
        project_dir: Folder of the project.

    Returns:
        The ids, empty when none was ever marked.
    """
    data = read_json(in_progress_path(project_dir), {})
    images = data.get("images", []) if isinstance(data, dict) else []
    return {str(i) for i in images}


def is_in_progress(listed: set[str], image_id: str, labels: list[Label] | None) -> bool:
    """Whether an image is in progress: listed and with a shape a person drew or accepted.

    Args:
        listed: The ids of :func:`load_in_progress`.
        image_id: The image.
        labels: Its labels (None: not in the annotations).

    Returns:
        True when it is listed and has a label that is not a pre-annotation.
    """
    return image_id in listed and any(not is_preannotation(lb) for lb in labels or [])


def in_progress_ids(project_dir: Path, images: dict[str, list[Label]], ids: Iterable[str]) -> set[str]:
    """Ids (among ``ids``) of the images in progress: neither "Annotated" nor "Not annotated" (#3671).

    Every screen counts them apart, and the split and the training leave them out until they are complete.

    Args:
        project_dir: Folder of the project.
        images: Labels per image id (``AnnotationSet.images``).
        ids: The image ids to look at.

    Returns:
        The ids listed in ``in_progress.json`` that have a label a person drew or accepted (see
        :func:`is_in_progress`).
    """
    listed = load_in_progress(project_dir)
    if not listed:
        return set()
    return {i for i in ids if i in images and is_in_progress(listed, i, images[i])}


def next_in_progress(listed: set[str], image_id: str, labels: list[Label], complete: bool | None) -> bool:
    """Whether an image is in progress after a save.

    Args:
        listed: The ids of :func:`load_in_progress`.
        image_id: The image saved.
        labels: Its labels now.
        complete: True: marked complete; False: in progress (the annotator sends it while the person draws on
            an image not yet complete); None: the mark does not change (an import, a sync, a review).

    Returns:
        True when the image is in progress now (never without a label a person drew or accepted).
    """
    if not any(not is_preannotation(lb) for lb in labels):
        return False
    return image_id in listed if complete is None else not complete


def write_in_progress(project_dir: Path, listed: set[str], image_id: str, now: bool) -> None:
    """Marks or unmarks one image, writing the file only when the list changes.

    Args:
        project_dir: Folder of the project (the caller holds the annotations lock).
        listed: The ids of :func:`load_in_progress`.
        image_id: The image.
        now: Whether it is in progress now.
    """
    if now == (image_id in listed):
        return
    changed = listed | {image_id} if now else listed - {image_id}
    write_json(in_progress_path(project_dir), {"images": sorted(changed)})


def forget_in_progress(project_dir: Path, ids: Iterable[str]) -> None:
    """Takes deleted images out of the images in progress: a file imported again starts without it (#4444).

    Args:
        project_dir: Folder of the project (the caller holds the annotations lock).
        ids: The images deleted.
    """
    listed = load_in_progress(project_dir)
    left = listed - set(ids)
    if left != listed:
        write_json(in_progress_path(project_dir), {"images": sorted(left)})
