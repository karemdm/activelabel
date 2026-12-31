"""Edit the labels of one image inside ActiveLabel (``GET/PUT /projects/{id}/images/{image_id}/labels``).

The person reads the labels of an image with a ``revision`` and sends the whole new list back with that
revision. The save is refused when the labels changed meanwhile (another edit, a synchronization, an
import, a pre-annotation), when a class is not in the project (unless the person agrees to add it) and when
a label does not pass the same checks as an import: the shape the project type needs, geometry inside the
image and the number of points of a pose.

A saved edit is a local change: the CVAT link of the project marks the image as edited here
(:func:`activelabel.annotations.links.mark_edited`), so the next comparison sends it instead of calling it a
conflict, even when the change is smaller than the comparison's tolerance.
"""

from __future__ import annotations

import copy
import math
from collections import Counter
from dataclasses import dataclass
from typing import Any

from activelabel.annotations import links
from activelabel.core.errors import CodedError, ConflictError
from activelabel.images.tags import load_tags
from activelabel.labels.history import image_history, load_history, record_changes
from activelabel.labels.in_progress import (
    is_in_progress,
    load_in_progress,
    next_in_progress,
    write_in_progress,
)
from activelabel.labels.model import (
    BOX_INVALID,
    KEYPOINTS_COUNT_MISMATCH,
    MULTIPLE_CLASSES,
    NO_GEOMETRY,
    AnnotationSet,
    Label,
    annotations_lock,
    is_preannotation,
    load_annotations,
    load_annotations_readonly,
    revision,
    save_annotations,
    saved_geometry_problem,
)
from activelabel.labels.provenance import settle_sources
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project, ProjectStore

OUTSIDE_IMAGE = "outside_image"
SHAPE_INVALID = "shape_invalid"
GEOMETRY_NOT_FOR_TASK = "geometry_not_for_task"
EDIT_PROBLEMS = (
    NO_GEOMETRY,
    BOX_INVALID,
    "polygon_too_few_points",
    KEYPOINTS_COUNT_MISMATCH,
    MULTIPLE_CLASSES,
    OUTSIDE_IMAGE,
    SHAPE_INVALID,
    GEOMETRY_NOT_FOR_TASK,
)
EDGE = 1e-6  # rounding allowed past the border of the image (relative units)
MAX_LISTED = 20  # problems listed in the error; the count covers all of them
ALLOWED = {  # the shapes a label of each project type may carry
    Task.CLASSIFICATION: set(),
    Task.DETECTION: {"bbox"},
    Task.SEGMENTATION: {"bbox", "polygons", "holes"},
    Task.KEYPOINTS: {"bbox", "keypoints"},
}


@dataclass
class Saved:
    """What :func:`save_image_labels` stored.

    Attributes:
        labels: the labels of the image now (class names in the project's spelling).
        revision: their new revision.
        classes_added: the classes added to the project by this save.
        annotated: the image is in the annotations (False: "not annotated", #3522).
        in_progress: the image has shapes not yet marked complete (#3563).
    """

    labels: list[Label]
    revision: str
    classes_added: list[str]
    annotated: bool = True
    in_progress: bool = False


def project_schema(project: Project) -> dict[str, Any]:
    """What a reader needs to draw the labels of a project: classes, colors, keypoints and attributes.

    Args:
        project: the project.

    Returns:
        ``{classes, class_colors, keypoints, attributes}`` (``class_colors``: the color of each class,
        #1503; ``keypoints``: names, flip pairs and skeleton, see
        :meth:`activelabel.workspace.projects.Project.keypoint_schema`; ``attributes``: the label
        attributes, #702).
    """
    return {
        "classes": list(project.classes),
        "class_colors": dict(project.class_colors),
        "keypoints": project.keypoint_schema(),
        "attributes": [dict(a) for a in project.attributes],
    }


def image_labels(project: Project, project_dir: Any, image_id: str, schema: bool = True) -> dict[str, Any]:
    """The labels of one image with its revision and tags, and the project's schema unless the caller has it.

    Args:
        project: the project (its classes and keypoint schema).
        project_dir: the project folder.
        image_id: id of the image (an image without labels gives an empty list).
        schema: add :func:`project_schema` (False: a caller that already has the classes, such as the
            annotator, gets only the labels, #1957).

    Returns:
        ``{labels, annotated, in_progress, revision, tags}`` (``annotated``: the image is in the annotations,
        so an empty list means "no objects" and not "not annotated yet", #3522; ``in_progress``: it has shapes
        not yet marked complete, #3563; ``tags``: the image's own tags), with the keys of
        :func:`project_schema` when ``schema`` is True.
    """
    annotations = load_annotations_readonly(project_dir)  # only read: no copy of the whole set (#1957)
    labels = annotations.images.get(image_id, []) if annotations else []
    found = {
        "labels": [lb.as_dict() for lb in labels],
        "annotated": annotations is not None and image_id in annotations.images,
        "in_progress": is_in_progress(load_in_progress(project_dir), image_id, labels),
        "revision": revision(labels),
        "tags": load_tags(project_dir).get(image_id, []),
    }
    told = image_history(load_history(project_dir).get(image_id), labels)
    if told:
        found["history"] = told  # who, how and when, only when there is something (#4245)
    return {**found, **project_schema(project)} if schema else found


def labels_of_images(project: Project, project_dir: Any, image_ids: list[str]) -> dict[str, Any]:
    """The labels of several images in one answer, with the project's schema once (a gallery page, #1957).

    Args:
        project: the project.
        project_dir: the project folder.
        image_ids: the images (an image without labels, or not in the project, gives an empty list).

    Returns:
        ``{images: {image id: labels}}`` with the keys of :func:`project_schema`.
    """
    annotations = load_annotations_readonly(project_dir)
    stored = annotations.images if annotations else {}
    images = {i: [lb.as_dict() for lb in stored.get(i, [])] for i in image_ids}
    return {"images": images, **project_schema(project)}


def _numbers(value: Any, size: int | None = None) -> bool:
    """Whether ``value`` is a list of finite numbers (of length ``size`` when given).

    Args:
        value: the value to test.
        size: the length required, or None for any length.

    Returns:
        True when it is such a list.
    """
    if not isinstance(value, list) or (size is not None and len(value) != size):
        return False
    return all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in value)


def _shape_ok(label: Label) -> bool:
    """Whether the geometry of a label has the right structure (lengths, finite numbers, visibility).

    Args:
        label: the label.

    Returns:
        True when the box has 4 numbers, every polygon and hole point 2 and every keypoint 3 (``[x, y,
        visibility]``, visibility 0, 1 or 2), and holes come with the polygons they are cut from.
    """
    if label.bbox is not None and not _numbers(label.bbox, 4):
        return False
    for rings in (label.polygons, label.holes):
        if rings is not None and not (
            isinstance(rings, list)
            and all(isinstance(r, list) and all(_numbers(p, 2) for p in r) for r in rings)
        ):
            return False
    if label.holes and not label.polygons:
        return False
    points = label.keypoints
    if points is not None and not (isinstance(points, list) and all(_numbers(p, 3) for p in points)):
        return False
    return all(p[2] in (0, 1, 2) for p in points or [])


def _inside(value: float) -> bool:
    """Whether a relative coordinate lies on the image (with :data:`EDGE` of rounding).

    Args:
        value: the coordinate.

    Returns:
        True when it is between 0 and 1.
    """
    return -EDGE <= value <= 1 + EDGE


def _outside(label: Label) -> bool:
    """Whether some geometry of a label goes past the border of the image.

    Args:
        label: a label whose shape passed :func:`_shape_ok`.

    Returns:
        True when the box, a polygon or hole point or a labeled keypoint lies outside the image.
    """
    if label.bbox:
        x, y, w, h = label.bbox
        if not all(_inside(v) for v in (x, y, x + w, y + h)):
            return True
    points = [p for ring in (label.polygons or []) + (label.holes or []) for p in ring]
    points += [p for p in label.keypoints or [] if p[2] > 0]
    return any(not (_inside(p[0]) and _inside(p[1])) for p in points)


def expected_points(images: dict[str, list[Label]], image_id: str, labels: list[Label]) -> dict[str, int]:
    """How many points the poses of each class must have: the most common count of the other images.

    Args:
        images: the project's labels by image id.
        image_id: the image being edited (its stored labels do not count).
        labels: the new labels of the image (they decide for a class no other image has).

    Returns:
        The number of points by class name (lower case).
    """
    others: dict[str, Counter[int]] = {}
    for key, items in images.items():
        for lb in items if key != image_id else []:
            if lb.keypoints:
                others.setdefault(lb.label.lower(), Counter())[len(lb.keypoints)] += 1
    mine: dict[str, Counter[int]] = {}
    for lb in labels:
        if isinstance(lb.keypoints, list) and lb.label.lower() not in others:
            mine.setdefault(lb.label.lower(), Counter())[len(lb.keypoints)] += 1
    return {name: found.most_common(1)[0][0] for name, found in {**mine, **others}.items()}


def label_problem(task: Task, label: Label, points: int | None) -> str | None:
    """The first thing that keeps one label from being saved, or None when it can be saved.

    Args:
        task: the project type.
        label: the label.
        points: how many points a pose of this class must have, or None when not known.

    Returns:
        One of :data:`EDIT_PROBLEMS` but ``multiple_classes``, or None.
    """
    if not _shape_ok(label):
        return SHAPE_INVALID
    shapes = ("bbox", "polygons", "holes", "keypoints")
    present = {name for name in shapes if getattr(label, name) is not None}
    if present - ALLOWED[task]:
        return GEOMETRY_NOT_FOR_TASK
    problem = saved_geometry_problem(task, label, points)  # a box to segment can be saved (#1932)
    if problem:
        return problem
    return OUTSIDE_IMAGE if _outside(label) else None


def check_labels(task: Task, labels: list[Label], points: dict[str, int]) -> list[dict[str, Any]]:
    """Every problem of a new list of labels for one image (pure: nothing is written).

    Args:
        task: the project type.
        labels: the new labels of the image.
        points: the number of points a pose of each class (lower case) must have.

    Returns:
        ``[{index, problem}]`` in label order (``index`` counts from 0); for classification more than one
        label is one ``multiple_classes`` problem at index 1.
    """
    found: list[dict[str, Any]] = []
    for index, label in enumerate(labels):
        if not label.label.strip():
            found.append({"index": index, "problem": SHAPE_INVALID})
            continue
        problem = label_problem(task, label, points.get(label.label.lower()))
        if problem:
            found.append({"index": index, "problem": problem})
    if task is Task.CLASSIFICATION and len(labels) > 1:
        found.append({"index": 1, "problem": MULTIPLE_CLASSES})
    return found


def _new_classes(project: Project, labels: list[Label]) -> list[str]:
    """The classes of ``labels`` the project does not have (ignoring case), in order of first use.

    Args:
        project: the project.
        labels: the new labels.

    Returns:
        The new class names as the labels spell them.
    """
    known = {c.lower() for c in project.classes}
    out: list[str] = []
    for lb in labels:
        name = lb.label.strip()
        if name.lower() not in known:
            known.add(name.lower())
            out.append(name)
    return out


def _checked(
    task: Task,
    annotations: AnnotationSet,
    image_id: str,
    labels: list[Label],
    expected: str,
    points: dict[str, int],
) -> None:
    """Refuse new labels for an image when they changed since read or do not pass the checks of an import.

    Args:
        task: the type of the project.
        annotations: the annotations as stored now.
        image_id: id of the image.
        labels: the new labels.
        expected: the revision the person read (:func:`revision`).
        points: how many points the poses of each class must have (:func:`expected_points`).

    Raises:
        CodedError: ``labels_changed`` or ``labels_invalid`` (see :func:`save_image_labels`).
    """
    current = annotations.images.get(image_id, [])
    if revision(current) != expected:
        raise ConflictError(
            "labels_changed",
            "The labels of this image changed since you opened it: reload them and edit again.",
            revision=revision(current),
        )
    problems = check_labels(task, labels, points)
    if problems:
        first = problems[0]
        raise CodedError(
            "labels_invalid",
            f"{len(problems)} labels cannot be saved (the first: label {first['index'] + 1}, "
            f"{first['problem']}).",
            count=len(problems),
            index=first["index"] + 1,
            problem=first["problem"],
            problems=problems[:MAX_LISTED],
        )


def _put(
    annotations: AnnotationSet, project: Project, image_id: str, labels: list[Label], annotated: bool = True
) -> list[Label]:
    """Store new labels of an image in the set, with the class names in the project's spelling.

    Args:
        annotations: the set (changed in place).
        project: the project (its classes).
        image_id: id of the image.
        labels: the new labels (an empty list over an image that had only pre-annotations takes the image out,
            see :func:`save_image_labels`).
        annotated: False with an empty list takes the image out: it goes back to "not annotated" (#3522).

    Returns:
        The labels stored.
    """
    canon = {c.lower(): c for c in project.classes}
    saved = [
        Label(**{**lb.__dict__, "label": canon.get(lb.label.strip().lower(), lb.label.strip())})
        for lb in labels
    ]
    current = annotations.images.get(image_id, [])
    if not saved and not annotated:
        annotations.images.pop(image_id, None)  # the "no objects" mark taken off (#3522)
    elif not saved and current and all(is_preannotation(lb) for lb in current):
        annotations.images.pop(image_id, None)  # all suggestions rejected: not empty (#1808)
    else:
        annotations.images[image_id] = saved
    return saved


def _for_one_image(project_dir: Any) -> AnnotationSet | None:
    """The labels of a project, ready to have one image replaced, without copying every label (#1957).

    The image dict and the source are new; the labels are the shared, cached ones. :func:`_put` replaces the
    list of the image instead of changing a label, and :func:`save_annotations` writes copies, so the cache
    is never changed.

    Args:
        project_dir: the project folder.

    Returns:
        The set, or None when the project has no labels yet.
    """
    shared = load_annotations_readonly(project_dir)
    if shared is None:
        return None
    return AnnotationSet(shared.task, list(shared.classes), dict(shared.images), copy.deepcopy(shared.source))


def save_image_labels(
    store: ProjectStore,
    project_id: int,
    image_id: str,
    labels: list[Label],
    expected: str,
    add_classes: bool = False,
    annotated: bool = True,
    complete: bool | None = None,
) -> Saved:
    """Replace the labels of one image, when they did not change since the person read them.

    The check of the revision and the write happen under the annotations lock. No safety copy is made (one
    image changes; the copies are kept for bulk changes). The image is then marked as edited here in the
    project's links (see :func:`activelabel.annotations.links.mark_edited`). The origin of each label is
    settled against the stored ones (:func:`activelabel.labels.provenance.settle_sources`, #4072).

    Args:
        store: the project store.
        project_id: id of the project.
        image_id: id of the image (the caller checks that it is in the project).
        labels: the new labels of the image, in order (an empty list: the image has no objects; but over an
            image that had only pre-annotations it means they were all rejected, and the image goes back to
            "not annotated", as :func:`activelabel.annotations.review.reject_preannotations` does).
        expected: the revision the person read (:func:`revision`).
        add_classes: add the classes the project does not have instead of refusing them.
        annotated: False with no labels takes the image out of the annotations, so it is "not annotated" again
            instead of "no objects" (the mark taken off, #3522); ignored when there are labels.
        complete: True marks the image complete; False leaves an image with shapes "in progress" (#3563);
            None leaves the mark as it is.

    Returns:
        The saved labels, their revision, the classes added, whether the image is annotated and whether it is
        in progress.

    Raises:
        CodedError: ``labels_changed`` (the labels of the image changed meanwhile; ``params.revision`` is
            the current one), ``labels_invalid`` (a label does not pass the checks: ``count``, the first
            ``index`` counted from 1 and its ``problem``, and up to 20 ``problems``), ``classes_new`` (a class
            is not in the project and ``add_classes`` is False: ``classes``, ``count``), or a code of
            :func:`activelabel.workspace.projects.check_classes` for a class list the project cannot hold.
    """
    project_dir = store.dir(project_id)
    with annotations_lock(project_dir):
        project = store.get(project_id)
        annotations = _for_one_image(project_dir)
        shared = annotations is not None  # its other lists are the cached ones, unchanged (#1957)
        if annotations is None:
            annotations = AnnotationSet(project.task, list(project.classes), {}, {"format": "activelabel"})
        # only a pose has a number of points to keep: no pass over every label of another type (#2141)
        points = (
            expected_points(annotations.images, image_id, labels) if project.task is Task.KEYPOINTS else {}
        )
        _checked(project.task, annotations, image_id, labels, expected, points)
        before = annotations.images.get(image_id, [])
        labels = settle_sources(before, labels)  # never unchecked from here (#4072)
        added = _new_classes(project, labels)
        if added and not add_classes:
            raise ConflictError(
                "classes_new",
                f"These classes are not in the project: {', '.join(added)}. Add them, or pick another class.",
                classes=added,
                count=len(added),
            )
        if added:  # the store refuses a class list it cannot hold (CodedError) before writing anything
            project = store.update(project_id, classes=[*project.classes, *added])
        saved = _put(annotations, project, image_id, labels, annotated)
        listed = load_in_progress(project_dir)
        in_progress = next_in_progress(listed, image_id, saved, complete)
        if image_id in annotations.images:  # the cache keeps its own copy of the new list
            annotations.images[image_id] = [lb.copy() for lb in saved]
        annotations.task = project.task
        annotations.classes = list(project.classes)
        save_annotations(project_dir, annotations, handed_over=shared, changed=(image_id,))
        write_in_progress(project_dir, listed, image_id, in_progress)
        links.mark_edited(project_dir, image_id, saved)
        record_changes(
            project_dir, {image_id: (before, saved if image_id in annotations.images else [])}, None, complete
        )
    return Saved(saved, revision(saved), added, image_id in annotations.images, in_progress)


def save_many_image_labels(
    store: ProjectStore, project_id: int, changes: dict[str, tuple[list[Label], str]], via: str = "batch"
) -> tuple[list[str], list[dict[str, Any]]]:
    """Replace the labels of many images with one write of ``annotations.json`` (#1810).

    Each image gets the checks of :func:`save_image_labels` (its revision, the checks of an import, no new
    class; the number of points of a pose is the most common one of the project, counted once); an image
    refused is left as it is and the others go on. The images saved are marked as edited here in the
    project's links with one write too. No safety copy is made: the caller makes it.

    Args:
        store: the project store.
        project_id: id of the project.
        changes: for each image id (the caller checks that it is in the project), the new labels and the
            revision read.
        via: how the change was made, kept in the history of the labels (``batch`` or ``undo``, #4245).

    Returns:
        The ids saved, and the images refused as ``{id, problem}`` (``labels_changed``, ``labels_invalid``
        or ``classes_new``).
    """
    project_dir = store.dir(project_id)
    saved_ids: list[str] = []
    skipped: list[dict[str, Any]] = []
    with annotations_lock(project_dir):
        project = store.get(project_id)
        annotations = load_annotations(project_dir)
        if annotations is None:  # the first labels of the project
            annotations = AnnotationSet(project.task, list(project.classes), {}, {"format": "activelabel"})
        edited: dict[str, list[Label]] = {}
        before: dict[str, list[Label]] = {}
        common = expected_points(annotations.images, "", [])  # once for the batch, not once per image
        for image_id, (labels, expected) in changes.items():
            points = {**expected_points({}, image_id, labels), **common}
            try:
                _checked(project.task, annotations, image_id, labels, expected, points)
            except CodedError as exc:
                skipped.append({"id": image_id, "problem": exc.code})
                continue
            if _new_classes(project, labels):
                skipped.append({"id": image_id, "problem": "classes_new"})
                continue
            before[image_id] = annotations.images.get(image_id, [])
            edited[image_id] = _put(annotations, project, image_id, labels)
            saved_ids.append(image_id)
        if edited:
            annotations.task, annotations.classes = project.task, list(project.classes)
            save_annotations(project_dir, annotations)
            links.mark_edited_many(project_dir, edited)
            record_changes(project_dir, {i: (before[i], annotations.images.get(i, [])) for i in edited}, via)
    return saved_ids, skipped
