"""Export the images selected in Images with their annotations as they are now, without a dataset version.

The zip has the layout of a version export (YOLO, COCO or CSV, see docs/DATASETS.md) with every image in
the ``train`` group: no split is made. Only labels a person gave or checked go in (a pre-annotation still to
review is not an annotation yet), with the shape the project needs; an image of a classification or regression
project without such a label has nothing to say and is left out.
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.datasets.plan import usable_labels
from activelabel.exporting.version import ExportProgress, export_data
from activelabel.images.manifest import Manifest
from activelabel.labels.model import load_annotations_readonly, reviewed_images
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project

#: The group every selected image goes in.
GROUP = "train"
#: Most images one export of a selection takes (the ids come in one request).
MAX_SELECTED = 100_000


def selection_data(project_dir: Path, project: Project, ids: Iterable[str]) -> dict[str, Any]:
    """What stands for a version in the export of a selection: the images, the classes and the labels now.

    Args:
        project_dir: folder of the project.
        project: the project (its task, classes, points and attributes).
        ids: the ids of the selected images (unknown ones are left out).

    Returns:
        ``type``, ``classes``, ``keypoints``, ``attributes``, ``parts`` (``{"train": ids}``), ``labels`` and
        ``left_out`` (selected images of the project that are not in the export).

    Raises:
        CodedError: ``export_selection_empty`` when no selected image is in the project or none has a label
            a classification or regression export can hold.
    """
    known = {record.id for record in Manifest(project_dir).all_readonly()}
    chosen = [i for i in dict.fromkeys(ids) if i in known]
    annotations = load_annotations_readonly(project_dir)
    people = reviewed_images(annotations.images if annotations else {})
    task = project.task
    labels, _ = usable_labels(task, {i: people[i] for i in chosen if people.get(i)}, project.keypoint_count())
    placed = chosen
    if task in (Task.CLASSIFICATION, Task.REGRESSION):  # a whole-image label is the export: none, nothing
        placed = [i for i in chosen if labels.get(i)]
    if not placed:
        raise CodedError("export_selection_empty", "None of the selected images can be exported.")
    found = {lb.label for i in placed for lb in labels.get(i, [])}
    return {
        "type": task.value,
        "classes": list(project.classes) + sorted(c for c in found if c not in project.classes),
        "keypoints": project.keypoint_schema() if task is Task.KEYPOINTS else None,
        "attributes": [dict(a) for a in project.attributes],
        "parts": {GROUP: placed},
        "folds": None,
        "labels": {i: [lb.as_dict() for lb in labels[i]] for i in placed if labels.get(i)},
        "left_out": len(chosen) - len(placed),
    }


def export_selection(
    project_dir: Path,
    project: Project,
    ids: list[str],
    fmt: str,
    target: Path,
    with_images: bool = True,
    progress: ExportProgress | None = None,
) -> dict[str, Any]:
    """Write the selected images and their annotations now as a zip.

    Args:
        project_dir: folder of the project.
        project: the project.
        ids: the ids of the selected images.
        fmt: ``yolo``, ``coco`` or ``csv``.
        target: the zip file to write.
        with_images: put the image files in the zip (False: only the labels).
        progress: told ``(images written, images in all)``; it may raise to stop the export.

    Returns:
        The summary of the export (``format``, ``type``, ``images``, ``groups``, ``size_bytes``) with
        ``left_out``.

    Raises:
        CodedError: see :func:`selection_data` and :func:`activelabel.exporting.version.export_data`.
    """
    data = selection_data(project_dir, project, ids)
    summary = export_data(project_dir, data, fmt, target, with_images, progress)
    return {**summary, "left_out": data["left_out"]}
