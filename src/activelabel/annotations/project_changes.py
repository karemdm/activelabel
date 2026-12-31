"""What changing the task or the classes of a project does to its ground truth.

The decisions (convert or discard the annotations of another task, remove the labels of removed classes) and
the writing of ``annotations.json`` with its backup live here; the web layer only translates the errors.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from activelabel.annotations.convert import conversion_possible, convert_annotations
from activelabel.core.errors import CodedError
from activelabel.labels.history import label_key, moved_keys, record_renames
from activelabel.labels.model import (
    AnnotationSet,
    annotations_lock,
    annotations_path,
    load_annotations,
    save_annotations,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import Project, ProjectStore
from activelabel.workspace.renames import case_renames, rename_classes


class DecisionRequired(CodedError):
    """A change needs a decision about the annotations first (HTTP 409 at the web layer); nothing changed."""


@dataclass
class ProjectChange:
    """The outcome of :func:`change_project`.

    Attributes:
        project: The project after the change.
        annotations_result: What was decided for the annotations of another task, or ``None``.
        classes_result: What removing classes took from the labels, or ``None``.
        mode_to_instance: ``True`` when a semantic segmentation project became an instance one.
    """

    project: Project
    annotations_result: dict[str, Any] | None
    classes_result: dict[str, int] | None
    mode_to_instance: bool


def label_counts(annotations: AnnotationSet) -> tuple[int, int]:
    """Images with labels and labels of a ground truth.

    Args:
        annotations: The ground truth.

    Returns:
        ``(images with labels, labels)``.
    """
    return sum(1 for v in annotations.images.values() if v), sum(len(v) for v in annotations.images.values())


def classes_used(annotations: AnnotationSet, keep: set[str]) -> dict[str, dict[str, Any]]:
    """Classes of the ground truth that are not in ``keep`` (lower case): name -> labels and image ids.

    Args:
        annotations: The ground truth.
        keep: Class names to keep (lower case).

    Returns:
        The other classes the labels use, each with its label count and image ids.
    """
    used: dict[str, dict[str, Any]] = {}
    for image_id, labels in annotations.images.items():
        for lb in labels:
            if lb.label.lower() not in keep:
                entry = used.setdefault(lb.label, {"labels": 0, "ids": set()})
                entry["labels"] += 1
                entry["ids"].add(image_id)
    return used


def with_classes(
    annotations: AnnotationSet, project: Project, project_dir: Path | None = None
) -> AnnotationSet:
    """The ground truth with the class list of the project (so ``class_names`` never lags behind).

    Labels whose class differs from a project class only in case take the project's spelling: a class
    renamed that way (``cat`` -> ``Cat``) keeps its labels, and a version never gets both names.

    Args:
        annotations: The ground truth; changed in place.
        project: The project, with its class list already updated.
        project_dir: Folder of the project: the labels renamed keep their history (#4245); None: not kept.

    Returns:
        ``annotations``, with the project's class list and spelling.
    """
    annotations.classes = list(project.classes)
    spelling = {c.lower(): c for c in project.classes}
    names = {
        lb.label: spelling[lb.label.lower()]
        for labels in annotations.images.values()
        for lb in labels
        if spelling.get(lb.label.lower(), lb.label) != lb.label
    }
    keys: dict[str, dict[str, str]] = {}
    for image_id, labels in annotations.images.items():
        before = [label_key(lb) for lb in labels] if names and project_dir is not None else []
        for label in labels:
            label.label = spelling.get(label.label.lower(), label.label)
        if before:
            keys[image_id] = moved_keys(before, labels)
    if names and project_dir is not None:
        record_renames(project_dir, keys, names)
    return annotations


def decide_task_change(
    ground_truth: AnnotationSet | None, task: Task | None, action: str | None
) -> tuple[dict[str, Any] | None, AnnotationSet | None]:
    """What a change of task does to the annotations: refuse without a decision, else apply it.

    Args:
        ground_truth: The annotations of the project (None when the task does not change).
        task: The new task (None: the task is not changed).
        action: ``convert`` or ``discard``, or None when no decision was given.

    Returns:
        ``(result, converted)``: the summary of the decision (None when nothing was decided) and the
        converted annotations (None unless the decision was to convert).

    Raises:
        DecisionRequired: ``task_change_annotations`` without a decision (params ``options`` and counts).
        CodedError: ``annotations_not_convertible``.
    """
    if not (ground_truth and ground_truth.images and task is not None and ground_truth.task is not task):
        return None, None
    images, labels = label_counts(ground_truth)
    old = ground_truth.task
    if action is None:
        raise DecisionRequired(
            "task_change_annotations",
            (
                f"This project has annotations for {old.value.capitalize()} ({images} images). "
                f"Changing the task to {task.value.capitalize()} needs a decision about them."
            ),
            from_task=old.value,
            to_task=task.value,
            images=images,
            labels=labels,
            options=["convert", "discard"] if conversion_possible(old, task) else ["discard"],
        )
    converted: AnnotationSet | None = None
    if action == "convert":
        converted = convert_annotations(ground_truth, task)
        if converted is None:
            raise CodedError(
                "annotations_not_convertible",
                f"Annotations for {old.value} cannot be converted to {task.value}.",
                from_task=old.value,
                to_task=task.value,
            )
        images, labels = label_counts(converted)
    return {"action": action, "images": images, "labels": labels}, converted


def decide_class_removal(
    classes: list[str], action: str | None, current: AnnotationSet | None
) -> tuple[dict[str, int] | None, AnnotationSet | None]:
    """What removing classes does to the labels that use them: refuse without a decision, else clean them.

    Args:
        classes: The new class list.
        action: ``remove_annotations``, or None when no decision was given.
        current: The annotations the new classes are checked against (None: the project has none).

    Returns:
        ``(classes_result, cleaned)``: the counts of what was removed and the annotations without those
        labels (both None when no class in use is removed).

    Raises:
        DecisionRequired: ``classes_in_use`` without a decision (params ``classes`` and ``options``).
    """
    keep = {c.lower() for c in classes}
    used = classes_used(current, keep) if current else {}
    if not used or current is None:
        return None, None
    if action is None:
        names = ", ".join(used)
        n_labels = sum(u["labels"] for u in used.values())
        n_images = len({i for u in used.values() for i in u["ids"]})
        raise DecisionRequired(
            "classes_in_use",
            (
                f"The classes {names} are used by {n_labels} annotations in {n_images} images."
                if len(used) > 1
                else f"The class {names} is used by {n_labels} annotations in {n_images} images."
            ),
            classes=[{"name": n, "labels": u["labels"], "images": len(u["ids"])} for n, u in used.items()],
            options=["remove_annotations"],
        )
    kept = {k: [lb for lb in v if lb.label.lower() in keep] for k, v in current.images.items()}
    removed = sum(len(v) for v in current.images.values()) - sum(len(v) for v in kept.values())
    touched = sum(1 for k, v in kept.items() if len(v) != len(current.images[k]))
    cleaned = AnnotationSet(current.task, current.classes, kept, current.source)
    return {"removed_labels": removed, "images": touched}, cleaned


def _write_ground_truth(
    project_dir: Path,
    project: Project,
    task_result: dict[str, Any] | None,
    converted: AnnotationSet | None,
    cleaned: AnnotationSet | None,
    touched: bool,
) -> None:
    """Write ``annotations.json`` after the project changed: converted, discarded, cleaned or just following.

    Args:
        project_dir: Folder of the project.
        project: The project after the change.
        task_result: The summary of the task decision (None when none was made).
        converted: The converted annotations (None unless converted).
        cleaned: The annotations without the removed classes (None when none was removed).
        touched: Whether the task or the classes were part of the change.
    """
    if converted is not None:
        save_annotations(project_dir, with_classes(cleaned or converted, project))
    elif task_result is not None:
        make_backup(project_dir, "task")
        annotations_path(project_dir).unlink()
    elif cleaned is not None:
        make_backup(project_dir, "classes")
        save_annotations(project_dir, with_classes(cleaned, project, project_dir))
    elif touched:
        current = load_annotations(project_dir)  # one without images needed no decision: it just follows
        if current is not None and (current.classes != project.classes or current.task is not project.task):
            current.task = project.task
            save_annotations(project_dir, with_classes(current, project, project_dir))


def change_project(
    store: ProjectStore,
    project_id: int,
    changes: dict[str, Any],
    *,
    task: Task | None = None,
    classes: list[str] | None = None,
    annotations: str | None = None,
    classes_action: str | None = None,
) -> ProjectChange:
    """Change a project and its ground truth under the annotations lock, backup included.

    Args:
        store: The project store.
        project_id: Id of the project.
        changes: The fields to store (see :meth:`~activelabel.workspace.projects.ProjectStore.update`).
        task: The new task, when it is asked for.
        classes: The new class list, when it is asked for.
        annotations: ``convert`` or ``discard``: what to do with the annotations of another task.
        classes_action: ``remove_annotations``: what to do with the labels of removed classes.

    Returns:
        The outcome: the project and what was decided for the annotations and the classes.

    Raises:
        DecisionRequired: A decision is missing; nothing changed.
        CodedError: The annotations cannot be converted, or the store rejects the change.
        ValueError: The store rejects the change.
    """
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        project = store.get(project_id)
        ground_truth = load_annotations(project_dir) if "task" in changes else None
        result, converted = decide_task_change(ground_truth, task, annotations)
        classes_result: dict[str, int] | None = None
        cleaned: AnnotationSet | None = None
        if classes is not None and not (result is not None and converted is None):  # not after a discard
            classes_result, cleaned = decide_class_removal(
                classes, classes_action, converted or load_annotations(project_dir)
            )
        old_classes = list(project.classes)
        before = project.effective_segmentation_mode()
        project = store.update(project_id, **changes)
        rename_classes(project_dir, case_renames(old_classes, project.classes))  # ``cat`` to ``Cat``
        _write_ground_truth(
            project_dir, project, result, converted, cleaned, classes is not None or task is not None
        )
        to_instance = before == "semantic" and project.effective_segmentation_mode() == "instance"
        return ProjectChange(project, result, classes_result, to_instance)
