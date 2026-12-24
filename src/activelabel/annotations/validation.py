"""Check a parse result against a project and say what the user can do."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable

from activelabel.annotations.context import bbox_of_points
from activelabel.annotations.duplicates import repeated_in
from activelabel.annotations.models import MAX_EXAMPLES, PROBLEMS, ParseResult, Problem, ValidationReport
from activelabel.labels.model import (
    KEYPOINTS_COUNT_MISMATCH,
    NO_GEOMETRY,
    REPEATED_TARGET,
    VALUE_INVALID,
    Label,
    task_of,
    validate_labels,
)
from activelabel.labels.tasks import Task
from activelabel.workspace.projects import Project

IMPORT = "import"
CHANGE_TASK = "change_task_and_import"
CONVERT = "convert_and_import"
DISCARD = "discard"
#: Project type -> the types of file whose labels ``convert_and_import`` turns into it: the box of each object
#: (into a segmentation project as a box to segment, which "Masks from boxes" outlines, #1932).
CONVERTIBLE = {
    Task.DETECTION: (Task.SEGMENTATION, Task.KEYPOINTS),
    Task.SEGMENTATION: (Task.DETECTION,),
}
#: Poses with another number of points than the project's named points (#992); without names the count is
#: compared with the most common one of the file (``keypoints_count_mismatch``).
KEYPOINTS_SCHEMA_MISMATCH = "keypoints_schema_mismatch"
#: A regression target the project does not have (#1032); only checked when the project already has targets.
TARGET_UNKNOWN = "target_unknown"
#: Shapes of a file that mixes kinds (box, polygon, points) and do not fit the project's task (#1032).
SHAPES_IGNORED = "shapes_ignored"
#: Shape kind of a label to the task that uses it. A box-only label is a ``box``; a polygon or a pose also
#: carry a box, but their kind is the richer shape.
SHAPE_TASKS = {"box": Task.DETECTION, "polygons": Task.SEGMENTATION, "keypoints": Task.KEYPOINTS}


def shape_kind(label: Label) -> str | None:
    """The kind of shape of a label, as a key of ``SHAPE_TASKS``.

    Args:
        label: any label.

    Returns:
        ``keypoints``, ``polygons`` or ``box`` (the richest the label has), None for a label with no shape.
    """
    if label.keypoints:
        return "keypoints"
    if label.polygons:
        return "polygons"
    return "box" if label.bbox else None


def ignored_shapes(labels: list[Label], task: Task) -> dict[str, int]:
    """Shapes of a file that mixes kinds and do not fit a task, with how many labels have each.

    Args:
        labels: all labels of the files.
        task: the project's task.

    Returns:
        ``{kind: count}`` for the kinds other than the task's, when the labels have more than one kind and
        one of them is the task's; empty otherwise (a file of one kind is a task mismatch, not a mix).
    """
    kinds = Counter(k for k in map(shape_kind, labels) if k)
    if len(kinds) < 2 or not any(SHAPE_TASKS[k] is task for k in kinds):
        return {}
    return {k: n for k, n in kinds.items() if SHAPE_TASKS[k] is not task}


def without_shapes(labels: dict[str, list[Label]], kinds: Iterable[str]) -> dict[str, list[Label]]:
    """The labels without the ones of some shape kinds.

    Args:
        labels: labels per image id.
        kinds: shape kinds to leave out (see ``SHAPE_TASKS``); none returns the same labels.

    Returns:
        A new dict with the other labels of every image.
    """
    out = set(kinds)
    return {k: [lb for lb in v if shape_kind(lb) not in out] for k, v in labels.items()}


def unknown_targets(labels: list[Label], project: Project) -> dict[str, int]:
    """Regression targets that the project does not have, with how many labels use each.

    Args:
        labels: all labels of the files.
        project: the project; one without classes has no targets yet and accepts any.

    Returns:
        ``{target: labels}`` grouped by spelling, empty for a project that has no targets.
    """
    known = {c.lower() for c in project.classes}
    if not known:
        return {}
    return dict(Counter(lb.label for lb in labels if lb.label.lower() not in known))


def target_ranges(labels: list[Label]) -> dict[str, dict[str, float | int]]:
    """How many values each regression target has in the files, with the smallest and the largest.

    Args:
        labels: all labels of the files.

    Returns:
        ``{target: {values, min, max}}`` in the order the targets first appear; a target is the spelling of
        its first label.
    """
    found: dict[str, dict[str, float | int]] = {}
    for lb in labels:
        if lb.value is None:
            continue
        row = found.setdefault(lb.label, {"values": 0, "min": lb.value, "max": lb.value})
        row["values"] += 1
        row["min"], row["max"] = min(row["min"], lb.value), max(row["max"], lb.value)
    return found


def _nothing_matched(result: ParseResult) -> Problem:
    """The error for files that matched no image: class folders or names that differ.

    Args:
        result: what the parser read (no image matched).

    Returns:
        ``no_class_folders`` for the class-folders format, else ``no_images_matched`` with the unmatched
        entries.
    """
    if result.format == "folders":
        level, message = PROBLEMS["no_class_folders"]
        return Problem(level, "no_class_folders", message, 0, [])
    level, message = PROBLEMS["no_images_matched"]
    return Problem(level, "no_images_matched", message, result.unmatched_count, result.unmatched[:5])


def _multiple_classes(result: ParseResult) -> list[Problem]:
    """The warning for classification images that have more than one class.

    Args:
        result: what the parser read, as classification labels.

    Returns:
        One ``multiple_classes`` warning with the count and example ids, or nothing.
    """
    many = [k for k, items in result.labels.items() if len({lb.label.lower() for lb in items}) > 1]
    if not many:
        return []
    message = f"{len(many)} images have more than one class; only the first one is kept"
    return [Problem("warning", "multiple_classes", message, len(many), many[:MAX_EXAMPLES])]


def _geometry_problems(
    task: Task, labels: dict[str, list[Label]], points: int | None, reported: set[str]
) -> list[Problem]:
    """The warnings for labels without the shape or value the task needs (the importer leaves them out).

    Args:
        task: the task the labels are read as.
        labels: labels per image id, without the ignored shape kinds.
        points: the project's number of named points, or None to compare with the most common count.
        reported: codes already reported (the parser already reports a value that is not a number).

    Returns:
        One warning per code found and not reported yet; ``keypoints_count_mismatch`` becomes
        ``keypoints_schema_mismatch`` when the project has named points.
    """
    found = validate_labels(task, labels, keypoints=points, saved=True)
    problems = []
    for code in (NO_GEOMETRY, KEYPOINTS_COUNT_MISMATCH, REPEATED_TARGET, VALUE_INVALID):
        if found.counts[code] and code not in reported:
            shown = KEYPOINTS_SCHEMA_MISMATCH if code == KEYPOINTS_COUNT_MISMATCH and points else code
            level, message = PROBLEMS[shown]
            problems.append(Problem(level, shown, message, found.counts[code], found.examples[code]))
    return problems


def _options(task: Task | None, matches: bool, converts: bool) -> list[str]:
    """What the user can do with the files, the preferred first.

    Args:
        task: the task the labels are read as; None when nothing can be imported.
        matches: whether that task is the project's.
        converts: whether the labels can be converted to the project's task (see ``CONVERTIBLE``).

    Returns:
        ``import`` or ``convert_and_import`` / ``change_task_and_import``, then always ``discard``.
    """
    if task is None:
        return [DISCARD]
    if matches:
        return [IMPORT, DISCARD]
    return [CONVERT, CHANGE_TASK, DISCARD] if converts else [CHANGE_TASK, DISCARD]


def validate(result: ParseResult, project: Project, names: dict[str, str] | None = None) -> ValidationReport:
    """Build the report the user sees before importing.

    Options: ``import`` (task matches), ``change_task_and_import`` (set the project task to the one the
    labels fit), ``convert_and_import`` (segmentation or keypoints to a detection project, or detection to a
    segmentation one, using the box of each object: see ``CONVERTIBLE``), ``discard``. Detection to
    classification is never offered. When nothing can be imported only ``discard`` is offered.

    Labels without the shape the task needs (a pose with another number of points than most, a regression
    image with two values of one target) are reported as ``no_geometry`` / ``keypoints_count_mismatch`` /
    ``repeated_target`` / ``value_invalid`` warnings, with the number
    (a pose project with named points expects one point per name: ``keypoints_schema_mismatch``)
    and example image ids; :func:`activelabel.annotations.importer.apply` leaves them out. A box without a
    polygon in a segmentation file is kept as a box to segment
    (:func:`activelabel.labels.model.box_to_segment`).

    A file that mixes shape kinds (boxes, polygons, points) is read as the project's task when that task fits
    one of the kinds present, instead of the richest kind (a project of boxes is not turned into a keypoints
    one by one pose); the other kinds are ``shapes_ignored`` (``report.shapes_ignored`` has the count per
    kind) and the importer leaves them out. When the richest kind is the project's task, the labels of the
    other kinds are ``no_geometry``. A regression target the project does not have (when it has targets)
    is a ``target_unknown`` warning with the target names, and is left out of ``classes_found``; all of
    them are in ``targets_unknown``, so that the person can map each to a target of the project.

    Objects that repeat another of the same image (same class, same box or shape) are a ``duplicate_objects``
    warning with their number and examples; a class that differs from the project's only in case is in
    ``classes_merged``, with the class it joins.

    Args:
        result: what the parser read.
        project: the project the files are meant for.
        names: ``{image id: file name}``, to name the images in the examples (the id is shown without it).

    Returns:
        The report with the inferred task, counts, problems and the options the user has.
    """
    labels = result.all_labels()
    inferred = task_of(labels)
    ignored = ignored_shapes(labels, project.task) if inferred is not project.task else {}
    inferred = project.task if ignored else inferred
    problems = [Problem(p.level, p.code, p.message, p.count, list(p.examples)) for p in result.problems]
    if result.images_matched == 0:
        # one message: "no_images_matched" carries the same count and examples as "unmatched_entries"
        problems = [p for p in problems if p.code != "unmatched_entries"]
        problems.insert(0, _nothing_matched(result))
    elif not labels:
        level, message = PROBLEMS["no_labels"]
        problems.insert(0, Problem(level, "no_labels", message, 0, []))
    if inferred is Task.CLASSIFICATION:
        problems.extend(_multiple_classes(result))
    if ignored:
        level, message = PROBLEMS[SHAPES_IGNORED]
        problems.append(
            Problem(
                level,
                SHAPES_IGNORED,
                message,
                sum(ignored.values()),
                [f"{k}: {n}" for k, n in ignored.items()],
            )
        )
    repeated, repeated_examples = repeated_in(
        inferred or project.task, without_shapes(result.labels, ignored), names
    )
    if repeated:
        level, message = PROBLEMS["duplicate_objects"]
        problems.append(Problem(level, "duplicate_objects", message, repeated, repeated_examples))
    matches = inferred is not None and inferred == project.task
    unknown = unknown_targets(labels, project) if matches and inferred is Task.REGRESSION else {}
    if unknown:
        level, message = PROBLEMS[TARGET_UNKNOWN]
        problems.append(Problem(level, TARGET_UNKNOWN, message, len(unknown), list(unknown)[:MAX_EXAMPLES]))
    converts = inferred in CONVERTIBLE.get(project.task, ())
    if inferred is not None and (
        matches or not converts
    ):  # labels the task cannot use are left out on import
        points = project.keypoint_count() if matches else None
        labels_kept = without_shapes(result.labels, ignored)
        problems.extend(_geometry_problems(inferred, labels_kept, points, {p.code for p in problems}))
    can_import = bool(labels) and not any(p.level == "error" for p in problems)
    options = _options(inferred if can_import else None, matches, converts)
    known = {c.lower() for c in project.classes}
    spelled = {c.lower(): c for c in project.classes}
    with_labels = sum(1 for v in result.labels.values() if v)
    return ValidationReport(
        format=result.format,
        inferred_task=inferred.value if inferred else None,
        project_task=project.task.value,
        task_matches=matches,
        classes_found=[c for c in result.classes if c not in unknown],
        classes_new=[c for c in result.classes if known and c.lower() not in known and c not in unknown],
        classes_merged={
            c: spelled[c.lower()]
            for c in result.classes
            if c.lower() in spelled and spelled[c.lower()] != c and c not in unknown
        },
        shapes_ignored=ignored,
        counts={
            "annotation_files": len(result.files),
            "images_matched": result.images_matched,
            "images_with_labels": with_labels,
            "images_without_labels": max(0, result.images_total - with_labels),
            "labels_total": len(labels),
            "labels_per_class": dict(Counter(lb.label for lb in labels)),
        },
        problems=problems,
        can_import=can_import,
        options=options,
        unmatched={"count": result.unmatched_count, "examples": result.unmatched[:5]},
        targets_unknown=unknown,
        targets_found=target_ranges(labels) if matches and inferred is Task.REGRESSION else {},
    )


def to_detection(label: Label) -> Label | None:
    """Box-only version of a label (its box, or the box of its polygons or visible keypoints).

    Args:
        label: any label.

    Returns:
        A label with only the box (and class and track), or None when the label has no box to keep.
    """
    bbox = label.bbox
    if bbox is None and label.polygons:
        bbox = bbox_of_points(p for ring in label.polygons for p in ring)
    if bbox is None and label.keypoints:
        bbox = bbox_of_points(k for k in label.keypoints if k[2] > 0)
    return Label(label.label, bbox=bbox, track=label.track) if bbox else None
