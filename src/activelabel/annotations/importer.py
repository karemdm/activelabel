"""Apply staged annotation files to a project's ground truth."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from activelabel.annotations.duplicates import add_labels
from activelabel.annotations.models import ParseResult
from activelabel.annotations.parsing import detect_format, parse
from activelabel.annotations.staging import discard_staged, get_target, load_staged
from activelabel.annotations.target import VideoTarget, build_target
from activelabel.annotations.validation import (
    CHANGE_TASK,
    CONVERT,
    DISCARD,
    IMPORT,
    ValidationReport,
    to_detection,
    validate,
    without_shapes,
)
from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.core.storage import now
from activelabel.images.manifest import Manifest
from activelabel.labels.attributes import clean_label, merge_specs, specs_of
from activelabel.labels.history import record_import
from activelabel.labels.keypoints import check_schema, infer_pairs
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_lock,
    common_keypoint_count,
    is_preannotation,
    load_annotations_readonly,
    save_annotations,
    saved_geometry_problem,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.backups import make_backup
from activelabel.workspace.projects import Project, ProjectStore, check_classes

YOLO_EXPORT_TASKS = (Task.DETECTION, Task.SEGMENTATION, Task.KEYPOINTS)
"""The tasks a YOLO export numbers classes in (classification is folders of class names)."""

ACTIONS = (IMPORT, CHANGE_TASK, CONVERT, DISCARD)
#: ``merge`` is the old API name of "complete" (images without labels are filled); ``add``: "Add objects"
MODES = ("replace", "merge", "add", "update")  # "update" is for regression values only


def completion_preview(existing: AnnotationSet | None, labels: dict[str, list[Label]]) -> dict[str, int]:
    """What the ``merge`` mode (shown as "Complete") would leave out of the files.

    Left out are the labels of images that already have labels, and an object the files repeat for one image
    (written once, as "Add objects" does).

    Args:
        existing: the labels the project has now, or None.
        labels: the labels read from the files, by image id.

    Returns:
        ``images_skipped`` (images of the files that have labels and are already annotated, so they
        keep the current ones), ``labels_skipped`` (the labels of those images that would not enter) and
        ``labels_repeated`` (labels left out of the other images because the files repeat them).
    """
    if existing is None:
        return {"images_skipped": 0, "labels_skipped": 0, "labels_repeated": 0}
    skipped = [items for key, items in labels.items() if items and existing.images.get(key)]
    repeated = sum(
        add_labels(existing.task, [], [replace(lb) for lb in items])[1]
        for key, items in labels.items()
        if items and not existing.images.get(key)
    )
    return {
        "images_skipped": len(skipped),
        "labels_skipped": sum(len(items) for items in skipped),
        "labels_repeated": repeated,
    }


def addition_preview(existing: AnnotationSet | None, labels: dict[str, list[Label]]) -> dict[str, int]:
    """What the ``add`` mode (shown as "Add objects") would do with the labels of the files.

    An object that repeats another of the same image in the files themselves is counted apart from one the
    image already has: "Add objects" writes it once.

    Args:
        existing: the labels the project has now, or None.
        labels: the labels read from the files, by image id (those the task cannot use are not counted).

    Returns:
        ``objects_added`` (labels that would enter), ``objects_skipped`` (labels of annotated images left out
        because the image already has them) and ``objects_repeated`` (labels left out because the files
        repeat them for the same image).
    """
    if existing is None:
        return {
            "objects_added": sum(len(v) for v in labels.values()),
            "objects_skipped": 0,
            "objects_repeated": 0,
        }
    usable = {k: [replace(lb) for lb in v] for k, v in labels.items()}
    _drop_unusable(existing.task, usable)
    added = skipped = repeated = 0
    for key, items in usable.items():
        own, again = add_labels(existing.task, [], items)
        current = existing.images.get(key)
        entering, left_out = add_labels(existing.task, current, own) if current else (own, 0)
        added += len(entering)
        skipped += left_out
        repeated += again
    return {"objects_added": added, "objects_skipped": skipped, "objects_repeated": repeated}


def _values_of(labels: list[Label] | None) -> dict[str, float | None]:
    """The values a regression image has, by target in lower case (pre-annotations are not values yet).

    Args:
        labels: the labels of the image, or None.

    Returns:
        ``{target in lower case: value}``.
    """
    return {lb.label.lower(): lb.value for lb in labels or [] if not is_preannotation(lb)}


def update_preview(existing: AnnotationSet | None, labels: dict[str, list[Label]]) -> dict[str, int]:
    """What the ``update`` mode (regression: "Update values") would do with the values of the files.

    Args:
        existing: the labels the project has now, or None.
        labels: the values read from the files, by image id (those the task cannot use are not counted).

    Returns:
        ``values_updated`` (values of a target the image already has, with another number), ``values_added``
        (values of a target the image has no value for) and ``values_unchanged`` (the same number again).
    """
    updated = added = unchanged = 0
    for key, items in labels.items():
        current = _values_of(existing.images.get(key) if existing else None)
        for lb in items:
            if lb.value is None:
                continue
            if lb.label.lower() not in current:
                added += 1
            elif current[lb.label.lower()] == lb.value:
                unchanged += 1
            else:
                updated += 1
    return {"values_updated": updated, "values_added": added, "values_unchanged": unchanged}


def replacement_preview(existing: AnnotationSet | None, labels: dict[str, list[Label]]) -> dict[str, int]:
    """What the ``replace`` mode (shown as "Replace") would remove and what would take its place.

    Args:
        existing: the labels the project has now, or None.
        labels: the labels read from the files, by image id (those the task cannot use are not counted).

    Returns:
        ``labels_removed`` and ``images_removed`` (the labels the project has now, and the images that have
        them: all of it goes before the import) and ``labels_entering`` (the labels of the files that enter).
    """
    usable = {k: [replace(lb) for lb in v] for k, v in labels.items()}
    task = existing.task if existing is not None else None
    if task is not None:
        _drop_unusable(task, usable)
    entering = sum(len(v) for v in usable.values())
    if existing is None:
        return {"labels_removed": 0, "images_removed": 0, "labels_entering": entering}
    current = [items for items in existing.images.values() if items]
    return {
        "labels_removed": sum(len(items) for items in current),
        "images_removed": len(current),
        "labels_entering": entering,
    }


def preview_labels(
    project: Project,
    result: ParseResult,
    report: ValidationReport,
    targets: dict[str, str] | None = None,
    classes: dict[str, str] | None = None,
) -> dict[str, list[Label]]:
    """The labels of the files as the import would spell them, for the previews of the modes.

    The classes take the project's spelling and the classes (regression: the columns) the person mapped to
    one of the project are renamed (as :func:`apply` does), so the previews count what the import will do.

    Args:
        project: the target project.
        result: what the files hold.
        report: the validation of ``result`` against the project.
        targets: regression: ``{target of the file: target of the project}``; empty for none mapped.
        classes: the other tasks: ``{class of the file: class of the project}``; empty for none mapped.

    Returns:
        Copies of the labels per image, without the ignored shapes.

    Raises:
        ValueError: a target or class mapped to one the project does not have
            (:class:`~activelabel.core.errors.CodedError` ``target_map_unknown`` or ``class_map_unknown``).
    """
    labels = {
        k: [replace(lb) for lb in v] for k, v in without_shapes(result.labels, report.shapes_ignored).items()
    }
    _project_names(labels, project.classes, _name_map(project.task, project.classes, targets, classes))
    return labels


def mode_previews(
    existing: AnnotationSet | None, labels: dict[str, list[Label]]
) -> dict[str, dict[str, int]]:
    """The three previews (complete, add, replace) of the labels of the files.

    Args:
        existing: the labels the project has now, or None.
        labels: the labels of the files, per image (see :func:`preview_labels`).

    Returns:
        ``{completion, addition, update, replacement}``, each as its ``*_preview`` function answers.
    """
    return {
        "completion": completion_preview(existing, labels),
        "addition": addition_preview(existing, labels),
        "update": update_preview(existing, labels),
        "replacement": replacement_preview(existing, labels),
    }


def mapped_previews(
    store: ProjectStore,
    project_id: int,
    manifest: Manifest,
    token: str,
    targets: dict[str, str],
    classes: dict[str, str] | None = None,
) -> dict[str, dict[str, int]]:
    """The previews of staged files again, with the classes (regression: columns) mapped to the project's.

    Args:
        store: the projects.
        project_id: id of the project.
        manifest: images of the project.
        token: staging token.
        targets: regression: ``{target of the file: target of the project}``.
        classes: the other tasks: ``{class of the file: class of the project}``.

    Returns:
        ``{completion, addition, update, replacement}`` as :func:`mode_previews` answers.

    Raises:
        FileNotFoundError: unknown, discarded or expired staging.
        ValueError: the files cannot be imported as they are, or a target or class is mapped to one the
            project does not have (:class:`~activelabel.core.errors.CodedError`).
    """
    project_dir = store.dir(project_id)
    project = store.get(project_id)
    staged = _read_staged(project_dir, manifest, token, project, IMPORT)
    labels = preview_labels(project, staged.result, staged.report, targets, classes)
    return mode_previews(load_annotations_readonly(project_dir), labels)


def _drop_unusable(
    task: Task, labels: dict[str, list[Label]], keypoints: int | None = None
) -> dict[str, int]:
    """Remove (in place) the labels the task cannot use; returns how many were left out per reason.

    Args:
        task: task the labels have to fit.
        labels: labels per image id; changed in place.
        keypoints: points a pose must have (the project's named points); None takes the most common count.

    Returns:
        How many labels were removed per reason (``{reason: count}``).
    """
    expected = keypoints or (common_keypoint_count(labels) if task is Task.KEYPOINTS else None)
    dropped: dict[str, int] = {}
    for key, items in labels.items():
        kept = []
        for label in items:
            problem = saved_geometry_problem(task, label, expected)
            if problem:
                dropped[problem] = dropped.get(problem, 0) + 1
            else:
                kept.append(label)
        labels[key] = kept
    return dropped


def _with_new_classes(
    project_classes: list[str], label_lists: Iterable[list[Label]], declared: Iterable[str]
) -> list[str]:
    """The project's classes followed by the classes of ``declared`` and ``label_lists`` it does not have.

    The new classes come in the order the files declare them (YOLO ``names``, COCO ``categories``), then those
    only the labels use, by first use. Names are compared ignoring case; a declared name that differs only in
    case keeps the project's spelling.

    Args:
        project_classes: classes the project has.
        label_lists: label lists whose classes are added when the project lacks them.
        declared: class names in the order of the files, added first.

    Returns:
        The project's classes followed by the new ones.
    """
    classes = list(project_classes)
    canon = {c.lower(): c for c in classes}
    seen = set(canon)
    for name in declared:
        if name.lower() not in seen:
            classes.append(name)
            seen.add(name.lower())
    for items in label_lists:
        for lb in items:
            if lb.label.lower() not in seen:
                classes.append(lb.label)
                seen.add(lb.label.lower())
    return classes


@dataclass
class _Changes:
    """What an import did to the project, for the summary it answers.

    Attributes:
        before: the project before the import.
        after: the project after the import.
        names: ``{class of the file in lower case: class of the project}`` for the classes mapped or named.
        dropped: ``{reason: count}`` of labels without the shape the task needs.
        reduced: images that had several classes (values) and kept only the first.
        converted: what was converted to the task of the project.
        attributes: the attributes of the project after the import.
        backup: the copy of the previous file (empty when there was none).
    """

    before: Project
    after: Project
    names: dict[str, str]
    dropped: dict[str, int]
    reduced: int
    converted: Any
    attributes: list[dict[str, Any]]
    backup: str


def _summary(action: str, mode: str, staged: _Staged, merged: Any, did: _Changes) -> dict[str, Any]:
    """The answer of :func:`apply` once the labels are written.

    Args:
        action: the action taken.
        mode: the mode of the merge.
        staged: the staged files, parsed and validated.
        merged: the outcome of the merge (images added, labels imported, kept and skipped).
        did: what the import did to the project.

    Returns:
        The summary described in :func:`apply`.
    """
    project, updated = did.before, did.after
    return {
        "action": action,
        "mode": mode,
        "project_id": project.id,
        "format": staged.fmt,
        "task": staged.task.value,
        "images_imported": merged.added,  # the same number as images_added (the old name)
        "labels_imported": merged.n_labels,
        "images_kept": merged.kept,
        "labels_skipped": merged.skipped,
        "labels_repeated": merged.repeated,
        "images_added": merged.added,
        "converted": did.converted,
        "classes_reduced": did.reduced,
        "labels_dropped": did.dropped,
        "backup": did.backup,
        "classes_added": [c for c in updated.classes if c not in project.classes],
        "class_map": _class_map(updated.classes, staged.result.class_ids, did.names),
        "attributes_added": [
            a["name"] for a in did.attributes if a["name"] not in {b["name"] for b in project.attributes}
        ],
        "problems": [p.as_dict() for p in staged.report.problems],
    }


def _class_map(
    classes: list[str], class_ids: dict[str, int], names: dict[str, str] | None = None
) -> list[dict[str, Any]]:
    """The ids the files give to their classes, when they differ from the position in the project.

    Args:
        classes: the classes of the project after the import.
        class_ids: the id each declared class has in the files.
        names: ``{class of the file in lower case: class of the project}`` for the classes the person mapped.

    Returns:
        ``{"id": <id in the file>, "class": <class in the project>}`` per declared class, ordered by id; empty
        when every class sits at the position its id says.
    """
    position = {c.lower(): i for i, c in enumerate(classes)}
    renamed = [(i, (names or {}).get(c.lower(), c)) for c, i in class_ids.items()]  # two ids may share one
    declared = sorted((i, c) for i, c in renamed if c.lower() in position)
    if all(position[c.lower()] == i for i, c in declared):
        return []
    return [{"id": i, "class": classes[position[c.lower()]]} for i, c in declared]


def _schema_changes(
    project: Project, task: Task, result: ParseResult, labels: dict[str, list[Label]]
) -> dict[str, Any]:
    """The keypoint schema the files declare, when the project has none yet and it fits the imported points.

    The left/right pairs are the file's own (YOLO ``flip_idx``) or else the ones the names suggest
    (``left_eye``/``right_eye``); they stay undefined when the names say nothing about sides.

    Args:
        project: the project; one that already has point names keeps its schema.
        task: the task the labels are imported as.
        result: what the files hold.
        labels: the labels that are imported, per image id.

    Returns:
        The fields to change on the project (``keypoint_names``, ``keypoint_flip_pairs`` and
        ``keypoint_skeleton``); empty when there is nothing to take.
    """
    count = common_keypoint_count(labels)
    if task is not Task.KEYPOINTS or project.keypoint_names or not result.keypoint_names:
        return {}
    if count != len(result.keypoint_names):
        return {}
    pairs = result.keypoint_flip_pairs
    if pairs is None:
        pairs = infer_pairs(result.keypoint_names) or None
    try:
        names, pairs, skeleton = check_schema(result.keypoint_names, pairs, result.keypoint_skeleton)
    except CodedError:
        return {}  # a schema the project would refuse (repeated names...): the points stay unnamed
    return {"keypoint_names": names, "keypoint_flip_pairs": pairs, "keypoint_skeleton": skeleton}


def _yolo_changes(project: Project, staged: _Staged, names: dict[str, str]) -> dict[str, Any]:
    """The names of a YOLO names file, kept so that a YOLO export keeps each class's number (#4284).

    Only the first YOLO import with a names file (``data.yaml``, ``classes.txt``...) of a detection,
    segmentation or pose project gives them; a later one leaves the numbers as they are.

    Args:
        project: the project before the import.
        staged: the staged files (their format, task and the number the file gives each class).
        names: ``{class of the file in lower case: class of the project}`` for the classes the person mapped.

    Returns:
        ``{"yolo_names": [name by number]}`` (a mapped class written as the project's class, a number the
        file skips as ``class_<n>``), or ``{}``.
    """
    ids = staged.result.class_ids
    if project.yolo_names or staged.fmt != "yolo" or not ids or staged.task not in YOLO_EXPORT_TASKS:
        return {}
    by_number: dict[int, str] = {}
    for name, number in ids.items():
        by_number.setdefault(number, names.get(name.lower(), name))
    return {"yolo_names": [by_number.get(n, f"class_{n}") for n in range(max(by_number) + 1)]}


def _attribute_changes(project: Project, task: Task, result: ParseResult) -> list[dict[str, Any]]:
    """The label attributes of the project after an import: its own plus those the files bring (#702).

    Args:
        project: the project; its attributes keep their definition.
        task: the task the labels are imported as (a regression value has no attributes).
        result: what the files hold.

    Returns:
        The attributes as ``project.json`` keeps them; the project's own when the files bring none, when the
        task is regression or when the project could not take them all.
    """
    if task is Task.REGRESSION or not result.attributes:
        return list(project.attributes)
    try:
        return merge_specs(project.attributes, result.attributes)
    except CodedError:
        return list(project.attributes)


def apply(
    store: ProjectStore,
    project_id: int,
    manifest: Manifest,
    token: str,
    action: str,
    mode: str = "replace",
    targets: dict[str, str] | None = None,
    classes: dict[str, str] | None = None,
    new_names: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run staged annotation files through parse and validate again, then act.

    Args:
        store: projects.
        project_id: target project.
        manifest: images of the project (active ones are matched).
        token: staging token from :func:`activelabel.annotations.staging.stage`.
        action: import, change_task_and_import, convert_and_import or discard.
        mode: ``replace`` swaps the labels of the active images (the labels of excluded images are kept, and
            the old file is copied first, see :mod:`activelabel.workspace.backups`); ``merge`` (shown as
            "Complete") adds labels only for images that have none yet: the images that already have labels
            keep them and the labels of the files for those images are not imported; ``add`` (shown as "Add
            objects") also fills images without labels, and appends to the annotated ones the labels of the
            files that they do not have (see :func:`activelabel.annotations.duplicates.add_labels`), after a
            safety copy. In both only the classes of the labels added are added to the project, and both are
            refused for labels of another task.
        targets: regression only: ``{target of the file: target of the project}``, the values of a column
            the project does not know imported as the values of one of its targets (an empty value, or a
            target left out, adds the column as a new target).
        classes: the other tasks: ``{class of the file: class of the project}``, a class imported as one of
            the project (an empty value, or a class left out, adds it as a new class).
        new_names: the other tasks: ``{class of the file: name}``, a class the files give no
            name (``class_0``) created under the name the person typed (an empty value keeps the file's name).

    Returns:
        Summary: action, mode, format, task, images/labels imported, kept (merge, add), ``labels_skipped``
        (add: labels the images already had), ``labels_repeated`` (add: labels the files repeat for one
        image), added classes, ``backup`` (the copy of the previous file, empty when there was none),
        ``labels_dropped`` (``{reason: count}`` of labels without the shape the task
        target, and kept only the first), ``attributes_added`` (the label attributes the files brought) and
        ``class_map`` (``{id, class}``, the id in the file and the class of the project after the mapping, per
        declared class; empty when the ids and the project's order agree).

    Raises:
        ValueError: unknown action or mode, action not allowed for these files (all three
            :class:`~activelabel.core.errors.CodedError`), nothing to import,
            or merge into labels of another task, or class names the project cannot hold, or a target or class
            mapped to one the project does not have (:class:`~activelabel.core.errors.CodedError`).
    """
    if action not in ACTIONS:
        raise CodedError("annotation_action_unknown", f"Unknown action: {action}", action=str(action))
    project_dir = store.dir(project_id)
    project = store.get(project_id)
    if mode not in MODES or (mode == "update" and project.task is not Task.REGRESSION):
        raise CodedError("annotation_mode_unknown", f"Unknown mode: {mode}", mode=str(mode))
    if action == DISCARD:
        discard_staged(project_dir, token)
        return {"action": DISCARD, "project_id": project_id}
    staged = _read_staged(project_dir, manifest, token, project, action)
    task, result = staged.task, staged.result
    labels, converted = _converted(action, staged)
    names = _name_map(task, project.classes, targets, classes, new_names)
    _project_names(labels, project.classes, names)
    dropped = _drop_unusable(task, labels, project.keypoint_count() if task is project.task else None)
    reduced = _one_per_image(task, labels)
    attributes = _attribute_changes(project, task, result)
    specs = specs_of(attributes)  # the values that fit them are kept, the others dropped
    labels = {k: [clean_label(specs, lb) for lb in v] for k, v in labels.items()}
    used_names = {lb.label.lower() for items in labels.values() for lb in items}
    declared = [names.get(c.lower(), c) for c in result.classes]
    declared_used = [c for c in declared if c.lower() in used_names]  # unused names are not created
    new_classes = _with_new_classes(project.classes, labels.values(), declared_used)
    check_classes(new_classes)  # before anything is written: a list the project would refuse stops the import

    # read, merge and write under one lock: a review, sync or pre-annotation saved meanwhile is kept
    with annotations_lock(project_dir):
        existing = load_annotations_readonly(project_dir)  # only read: the merge makes new lists (#1950)
        if mode in ("merge", "add", "update") and existing is not None:
            merged = _completed(mode, task, labels, existing)
            # only classes of the labels that were added: a skipped image must not add its class
            used = {lb.label.lower() for items in merged.imported for lb in items}
            declared = [c for c in declared if c.lower() in used]
            new_classes = _with_new_classes(project.classes, merged.imported, declared)
            check_classes(new_classes)
        else:
            merged = _replaced(task, labels, existing, staged.target, manifest)
        backup = make_backup(project_dir, mode) if mode != "merge" else ""
        source = {"format": staged.fmt, "files": result.files, "imported": now(), "mode": mode}
        # handed over: an image the import leaves alone keeps its text from the last save (#1950)
        final = AnnotationSet(task, new_classes, merged.final, source)
        save_annotations(project_dir, final, handed_over=True)
        record_import(project_dir, existing.images if existing is not None else {}, merged.final)  # #4245
        changes: dict[str, Any] = {}
        if task != project.task:
            changes["task"] = task
        if new_classes != project.classes:
            changes["classes"] = new_classes
        changes.update(_schema_changes(project, task, result, labels))
        changes.update(_yolo_changes(project, staged, names))
        if attributes != project.attributes:
            changes["attributes"] = attributes
        updated = store.update(project_id, **changes) if changes else project
    discard_staged(project_dir, token)
    did = _Changes(project, updated, names, dropped, reduced, converted, attributes, backup)
    return _summary(action, mode, staged, merged, did)


@dataclass
class _Staged:
    """The staged files of an import, parsed and validated again.

    Attributes:
        fmt: the format of the files.
        target: the video task the files are for (None: the active images of the project).
        result: what the files hold.
        report: the validation of ``result`` against the project.
        task: the task the labels are imported as.
    """

    fmt: str
    target: VideoTarget | None
    result: ParseResult
    report: ValidationReport
    task: Task


def _read_staged(project_dir: Path, manifest: Manifest, token: str, project: Project, action: str) -> _Staged:
    """Parse and validate the staged files again, and check that the action is one of their options.

    Args:
        project_dir: folder of the project.
        manifest: images of the project.
        token: staging token.
        project: the target project.
        action: import, change_task_and_import or convert_and_import.

    Returns:
        The parsed files, their validation and the task they are imported as.

    Raises:
        ValueError: an unknown format or task, or an action the files do not allow
            (:class:`~activelabel.core.errors.CodedError`).
    """
    files = load_staged(project_dir, token)
    fmt = detect_format(files, project.task)
    if fmt is None:
        raise CodedError("annotation_format_unknown", "The annotation format could not be recognized.")
    saved_target = get_target(project_dir, token)
    target = None
    if saved_target:
        target = build_target(
            project_dir, manifest, saved_target.get("task"), str(saved_target.get("class_name") or "")
        )
    images = target.images() if target else manifest.active_readonly()
    result = parse(files, fmt, images, target, manifest.excluded_readonly())
    report = validate(result, project, {r.id: r.name for r in images})
    if action not in report.options:
        raise CodedError(
            "annotation_action_not_possible",
            f"Action '{action}' is not possible for these files (options: {report.options}).",
            action=action,
            options=", ".join(report.options),
        )
    if report.inferred_task is None:
        raise CodedError("annotation_type_unknown", "The type of these annotations could not be recognized.")
    task = Task(report.inferred_task) if action == CHANGE_TASK else project.task
    return _Staged(fmt, target, result, report, task)


def _converted(action: str, staged: _Staged) -> tuple[dict[str, list[Label]], int]:
    """Copies of the labels of the files, without the ignored shapes, turned into boxes for a conversion.

    Args:
        action: the import action (``convert_and_import`` turns the labels into boxes).
        staged: the parsed files and their validation.

    Returns:
        The labels per image and how many were converted into boxes.
    """
    labels = {
        k: [replace(lb) for lb in v]
        for k, v in without_shapes(staged.result.labels, staged.report.shapes_ignored).items()
    }
    converted = 0
    if action == CONVERT:
        for key, items in labels.items():
            boxes = [to_detection(lb) for lb in items]
            converted += sum(1 for b in boxes if b)
            labels[key] = [b for b in boxes if b]
    return labels, converted


def _name_map(
    task: Task,
    known: list[str],
    targets: dict[str, str] | None,
    classes: dict[str, str] | None,
    new_names: dict[str, str] | None = None,
) -> dict[str, str]:
    """The names of the files the person mapped to one of the project, checked against the project.

    Args:
        task: the task of the import: regression maps ``targets``, the other tasks ``classes``.
        known: the classes (targets) of the project.
        targets: regression: ``{target of the file: target of the project}``.
        classes: the other tasks: ``{class of the file: class of the project}``.
        new_names: the other tasks: ``{class of the file: name typed}`` for classes the files gave
            no name; the name takes the project's spelling when the project has it. A class also in
            ``classes`` keeps that choice.

    Returns:
        ``{name of the file in lower case: name of the project as the project spells it}``; a name mapped to
        an empty value is left out (it keeps the file's name).

    Raises:
        ValueError: a name mapped to one the project does not have
            (:class:`~activelabel.core.errors.CodedError` ``target_map_unknown`` or ``class_map_unknown``).
    """
    regression = task is Task.REGRESSION
    chosen = (targets if regression else classes) or {}
    canon = {c.lower(): c for c in known}
    names: dict[str, str] = {}
    for source, dest in chosen.items():
        if not dest:
            continue
        if dest.lower() not in canon:
            if regression:
                message = f"'{dest}' is not a target of this project."
                raise CodedError("target_map_unknown", message, target=dest)
            raise CodedError("class_map_unknown", f"'{dest}' is not a class of this project.", name=dest)
        names[source.lower()] = canon[dest.lower()]
    if not regression:
        for source, typed in (new_names or {}).items():
            typed = typed.strip()
            if typed and source.lower() not in names:
                names[source.lower()] = canon.get(typed.lower(), typed)
    return names


def _project_names(labels: dict[str, list[Label]], known: list[str], names: dict[str, str]) -> None:
    """Spell the classes as the project does (``cat`` is ``Cat``) and rename the classes (targets) mapped.

    Args:
        labels: labels per image, changed in place.
        known: the classes (targets) of the project.
        names: ``{name of the file in lower case: name of the project}`` (see :func:`_name_map`).
    """
    canon = {c.lower(): c for c in known}
    for items in labels.values():
        for lb in items:
            lb.label = names.get(lb.label.lower()) or canon.get(lb.label.lower(), lb.label)


def _one_per_image(task: Task, labels: dict[str, list[Label]]) -> int:
    """Keep the first class of a classification image and the first value of each regression target.

    Args:
        task: the task of the import.
        labels: labels per image, changed in place.

    Returns:
        How many images had more and kept only the first.
    """
    reduced = 0
    if task is Task.CLASSIFICATION:  # one class per image: keep the first
        for key, items in labels.items():
            if len({lb.label.lower() for lb in items}) > 1:
                reduced += 1
            labels[key] = items[:1]
    elif task is Task.REGRESSION:  # one value per target and image: keep the first of each
        for key, items in labels.items():
            first: dict[str, Label] = {}
            for lb in items:
                first.setdefault(lb.label.lower(), lb)
            if len(first) < len(items):
                reduced += 1
            labels[key] = list(first.values())
    return reduced


@dataclass
class _Merged:
    """The labels an import leaves, and its counts.

    Attributes:
        final: the labels of every image after the import.
        added: images that received labels.
        n_labels: labels imported.
        kept: images whose labels stayed as they were (merge, add).
        skipped: labels the images already had (add).
        repeated: labels the files repeat for the same image (add): written once.
        imported: the lists of labels that entered (merge, add).
    """

    final: dict[str, list[Label]]
    added: int = 0
    n_labels: int = 0
    kept: int = 0
    skipped: int = 0
    repeated: int = 0
    imported: list[list[Label]] = field(default_factory=list)


def _still_open(task: Task, waiting: list[Label], entering: list[Label]) -> list[Label]:
    """The pre-annotations of an image that the labels entering from a file do not repeat.

    Args:
        task: the task of the import.
        waiting: the pre-annotations of the image.
        entering: the labels the file adds to the image.

    Returns:
        The pre-annotations still to review (a classification image that takes a class keeps none).
    """
    return [lb for lb in waiting if add_labels(task, entering, [lb])[0]]


def _updated(
    merged: _Merged, key: str, reviewed: list[Label], waiting: list[Label], items: list[Label]
) -> None:
    """Give a regression image the values of the file; the targets the file does not have stay.

    Args:
        merged: the outcome so far; receives the image and the counts.
        key: the id of the image.
        reviewed: the values the image has.
        waiting: the pre-annotations of the image.
        items: the values of the file for the image.
    """
    now = _values_of(reviewed)
    entering = [lb for lb in items if now.get(lb.label.lower()) != lb.value]
    merged.skipped += len(items) - len(entering)  # the same number again
    if not entering:
        merged.kept += 1
        return
    mine = {lb.label.lower() for lb in items}
    stay = [lb for lb in reviewed if lb.label.lower() not in mine]
    merged.final[key] = stay + items + _still_open(Task.REGRESSION, waiting, items)
    merged.added += 1
    merged.n_labels += len(entering)
    merged.imported.append(items)


def _completed(mode: str, task: Task, labels: dict[str, list[Label]], existing: AnnotationSet) -> _Merged:
    """The labels of a merge (images without labels only) or an add (also new labels of annotated images).

    A pre-annotation is not a label (#1806): an image that has only pre-annotations takes the labels of the
    file in both modes, and "add" compares the file with the labels a person made or accepted only. The
    pre-annotations the file repeats go; the others stay, still to review.

    Args:
        mode: ``merge``, ``add`` or ``update`` (regression: the values of the file replace the same targets').
        task: the task of the import.
        labels: the labels of the files, per image.
        existing: the labels of the project.

    Returns:
        The labels after the import and its counts.

    Raises:
        CodedError: the project has labels of another task.
    """
    if existing.task != task and any(existing.images.values()):
        raise CodedError(
            "annotation_task_other", f"Existing labels are of another task; use replace instead of {mode}."
        )
    merged = _Merged(dict(existing.images))
    final = merged.final
    for key, items in labels.items():
        current = final.get(key) or []
        reviewed = [lb for lb in current if not is_preannotation(lb)]
        waiting = [lb for lb in current if is_preannotation(lb)]
        if mode == "update" and items:
            _updated(merged, key, reviewed, waiting, items)
            continue
        if (reviewed and mode == "merge") or not items:
            if current:
                merged.kept += 1
            else:
                final.setdefault(key, [])
            continue
        if mode in ("add", "merge"):  # an object the files repeat for one image is written once
            items, again = add_labels(task, [], items)
            merged.repeated += again
        entering, left_out = add_labels(task, reviewed, items) if mode == "add" and current else (items, 0)
        merged.skipped += left_out
        if not entering:
            merged.kept += 1
            continue
        final[key] = reviewed + entering + _still_open(task, waiting, entering)
        merged.added += 1
        merged.n_labels += len(entering)
        merged.imported.append(entering)
    return merged


def _replaced(
    task: Task,
    labels: dict[str, list[Label]],
    existing: AnnotationSet | None,
    target: VideoTarget | None,
    manifest: Manifest,
) -> _Merged:
    """The labels of a replace: those of the files, plus the labels the import leaves alone.

    For the files of one video task only the images of that task are replaced; otherwise the excluded images
    keep their labels (unless those are of another task).

    Args:
        task: the task of the import.
        labels: the labels of the files, per image.
        existing: the labels of the project (None when it has none).
        target: the video task the files are for (None: the active images).
        manifest: images of the project.

    Returns:
        The labels after the import and its counts.

    Raises:
        ValueError: other images of a video import have labels of another task.
    """
    if target is not None and existing is not None:
        mine = {r.id for r in target.frames.values()}
        if existing.task != task and any(v for k, v in existing.images.items() if k not in mine):
            raise CodedError(
                "annotation_task_other_images",
                "Other images have labels of another task; change the task of the project first.",
            )
        final = {k: v for k, v in existing.images.items() if k not in mine}
    else:
        final = {}
        if existing is not None and existing.task == task:
            inactive = {r.id for r in manifest.all() if r.status != ACTIVE}
            final = {k: v for k, v in existing.images.items() if k in inactive}
    final.update(labels)
    return _Merged(final, sum(1 for v in labels.values() if v), sum(len(v) for v in labels.values()))
