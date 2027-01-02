"""Internal annotation format, the same for every task and every imported format.

Coordinates are relative to the image size (0..1), top-left origin, like FiftyOne.
A project keeps its ground truth in ``<project>/annotations.json``::

    {"task": "detection", "classes": ["cat", "dog"], "source": {...},
     "images": {"<image id>": [{"label": "cat", "bbox": [x, y, w, h]}, ...]}}
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import threading
from collections import Counter, OrderedDict
from collections.abc import Callable, Collection
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import check_shape, damaged, now, read_json, stamped, write_json, write_text
from activelabel.labels.tasks import Task

Point = list[float]  # [x, y]
Keypoint = list[float]  # [x, y, visibility]; visibility 0 = not labeled, 1 = hidden, 2 = visible
MISSING_CORNER = (0.0, 0.0)  # where tools that cannot leave a point empty (CVAT) put a point not labeled


def clamp01(value: float) -> float:
    """``value`` limited to the range 0..1 (relative coordinates).

    Args:
        value: a coordinate.

    Returns:
        ``value``, or 0 or 1 when it lies outside the range.
    """
    return min(1.0, max(0.0, value))


@dataclass
class Label:
    """One annotation: a class for the image, an object, or a value of the image (regression).

    Attributes:
        label: class name (regression: the name of the target the value is of).
        bbox: ``[x, y, width, height]`` (relative) for objects; None for image classes.
        polygons: one or more rings of ``[x, y]`` points (relative), for segmentation.
        keypoints: ``[x, y, visibility]`` per point (relative), for pose.
        score: confidence, for predictions; None for ground truth.
        track: identity of the object across frames (the CVAT track id; FiftyOne ``index``); None for
            objects that are not tracked.
        model: the saved model that made a pre-annotation (``m1``…); None for labels made by people.
        value: the number of a regression target for the image (#619); None for the other tasks.
        tags: tags of the label (as FiftyOne keeps them); None when it has none.
        attributes: values of the project's label attributes (``{name: value}``, #702), only those that differ
            from the default (see :mod:`activelabel.labels.attributes`); None when it has none.
        holes: rings of ``[x, y]`` points (relative) cut out of the ``polygons`` (#1663); None when the shape
            has no hole, so labels without holes are stored as before.
        box_fixed: True when the box of a pose was adjusted by hand: it no longer follows the points until the
            person fits it to them again (#3373); None for every other label.
        source: where a label of the ground truth came from (#4072): ``confirmed`` (a suggestion accepted one
            by one), ``corrected`` (a suggestion or an accepted label then changed by a person) or
            ``accepted_batch`` (accepted with others at once, not checked: it does not teach unless the
            project allows it, see :mod:`activelabel.labels.provenance`); None for a label a person made, or
            one saved before the origin was kept, and for a pre-annotation.
        interpolated: True for a box of a ``track`` that interpolation filled between two keyframes of the
            track (#4362, see :mod:`activelabel.annotations.tracks`): an annotation that teaches and goes into
            versions and exports (:mod:`activelabel.labels.provenance`), a keyframe once a person moves,
            resizes, reclassifies or confirms it; None for every other label, so labels without tracks are
            stored as before.
    """

    label: str
    bbox: list[float] | None = None
    polygons: list[list[Point]] | None = None
    keypoints: list[Keypoint] | None = None
    score: float | None = None
    track: int | None = None
    model: str | None = None
    value: float | None = None
    tags: list[str] | None = None
    attributes: dict[str, str | float | bool] | None = None
    holes: list[list[Point]] | None = None
    box_fixed: bool | None = None
    source: str | None = None
    interpolated: bool | None = None

    def copy(self) -> Label:
        """An independent copy: its lists and attributes are new, so changing it leaves this label as it is.

        Written field by field, much faster than ``copy.deepcopy`` over a project of many images (#1009).

        Returns:
            The copy.
        """
        return Label(
            self.label,
            None if self.bbox is None else list(self.bbox),
            None if self.polygons is None else [[list(p) for p in ring] for ring in self.polygons],
            None if self.keypoints is None else [list(k) for k in self.keypoints],
            self.score,
            self.track,
            self.model,
            self.value,
            None if self.tags is None else list(self.tags),
            None if self.attributes is None else dict(self.attributes),
            None if self.holes is None else [[list(p) for p in ring] for ring in self.holes],
            self.box_fixed,
            self.source,
            self.interpolated,
        )

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form without empty fields.

        The keys keep the order of the fields, and the lists are copies, as ``dataclasses.asdict`` gave them
        (written by hand, it is several times faster on a big project, #1009).

        Returns:
            The fields of the label that are not None.
        """
        return {k: v for k, v in self.copy().__dict__.items() if v is not None}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Label:
        """Inverse of :meth:`as_dict`.

        Args:
            data: a dict made by :meth:`as_dict`.

        Returns:
            The label.
        """
        return cls(
            label=str(data["label"]),
            bbox=data.get("bbox"),
            polygons=data.get("polygons"),
            keypoints=data.get("keypoints"),
            score=data.get("score"),
            track=data.get("track"),
            model=data.get("model"),
            value=None if data.get("value") is None else float(data["value"]),
            tags=[str(t) for t in data["tags"]] if data.get("tags") else None,
            attributes=dict(data["attributes"]) if data.get("attributes") else None,
            holes=data.get("holes") or None,
            box_fixed=True if data.get("box_fixed") else None,
            source=data.get("source") or None,
            interpolated=True if data.get("interpolated") is True else None,
        )


def same_value(a: float | None, b: float | None) -> bool:
    """Whether two regression values are the same number (both missing counts as the same).

    The comparison is exact up to floating point noise (a relative difference of 1e-9): a value has no
    tolerance of its own, unlike coordinates, because its scale depends on the target.

    Args:
        a: A value, or None.
        b: Another value, or None.

    Returns:
        True when both are None, or both are numbers that differ only by noise.
    """
    if a is None or b is None:
        return a is None and b is None
    return math.isclose(float(a), float(b), rel_tol=1e-9, abs_tol=1e-12)


def is_preannotation(label: Label) -> bool:
    """True for a label made by a model and not reviewed yet (see docs/PREANNOTATE.md).

    A pre-annotated class or object has the model's confidence (``score``); a predicted regression value has
    no confidence, only the ``model`` that made it (#712). Reviewing a label removes both.

    Args:
        label: the label to check.

    Returns:
        Whether the label has a ``score`` or a ``model``.
    """
    return label.score is not None or label.model is not None


def has_pending(labels: list[Label]) -> bool:
    """Whether an image still has a pre-annotation to review: then none of its labels is ground truth yet.

    An image reviewed only in part (one box accepted, the others waiting) is not reviewed (#1806): it stays
    out of training, evaluation and the counts of annotated images until every suggestion is accepted or
    rejected.

    Args:
        labels: the labels of one image.

    Returns:
        True when any label is a pre-annotation.
    """
    return any(is_preannotation(lb) for lb in labels)


def reviewed_images(images: dict[str, list[Label]]) -> dict[str, list[Label]]:
    """The images whose labels are all ground truth: those with a pending pre-annotation are left out.

    Args:
        images: image id -> its labels (``AnnotationSet.images``).

    Returns:
        image id -> its labels, only for the images without a pre-annotation (an image reviewed with no
        objects is kept, with its empty list).
    """
    return {k: v for k, v in images.items() if not has_pending(v)}


def image_values(labels: list[Label]) -> tuple[dict[str, float], dict[str, dict[str, Any]]]:
    """The values of one regression image, apart from the values a model predicted (#712).

    Args:
        labels: the labels of the image.

    Returns:
        ``(values, suggested)``: ``{target: number}`` of the values a person gave or accepted, and
        ``{target: {"value", "model"}}`` of the predicted values waiting for review.
    """
    values: dict[str, float] = {}
    suggested: dict[str, dict[str, Any]] = {}
    for lb in labels:
        if lb.value is None:
            continue
        if is_preannotation(lb):
            suggested[lb.label] = {"value": lb.value, "model": lb.model}
        else:
            values[lb.label] = lb.value
    return values, suggested


def task_of(labels: list[Label]) -> Task | None:
    """Task these labels fit best (None when there are no labels).

    Args:
        labels: the labels of one image or of a project.

    Returns:
        The task, from the richest shape found: values (regression), keypoints, then polygons, then boxes,
        else classification.
    """
    if not labels:
        return None
    if any(lb.value is not None for lb in labels):
        return Task.REGRESSION
    if any(lb.keypoints for lb in labels):
        return Task.KEYPOINTS
    if any(lb.polygons for lb in labels):
        return Task.SEGMENTATION
    if any(lb.bbox for lb in labels):
        return Task.DETECTION
    return Task.CLASSIFICATION


NO_GEOMETRY = "no_geometry"
POLYGON_TOO_FEW_POINTS = "polygon_too_few_points"
BOX_INVALID = "box_invalid"
KEYPOINTS_COUNT_MISMATCH = "keypoints_count_mismatch"
MULTIPLE_CLASSES = "multiple_classes"
UNKNOWN_CLASS = "unknown_class"
VALUE_INVALID = "value_invalid"
REPEATED_TARGET = "repeated_target"
LABEL_PROBLEMS = (
    NO_GEOMETRY,
    POLYGON_TOO_FEW_POINTS,
    BOX_INVALID,
    KEYPOINTS_COUNT_MISMATCH,
    MULTIPLE_CLASSES,
    UNKNOWN_CLASS,
    VALUE_INVALID,
    REPEATED_TARGET,
)
MAX_PROBLEM_EXAMPLES = 5


def has_geometry(task: Task, label: Label) -> bool:
    """Whether a label has the shape its task needs (classification needs none, regression a value).

    Args:
        task: the task the label must fit.
        label: the label.

    Returns:
        True when the shape the task needs is present.
    """
    if task is Task.CLASSIFICATION:
        return True
    if task is Task.REGRESSION:
        return label.value is not None
    if task is Task.DETECTION:
        return bool(label.bbox)
    if task is Task.SEGMENTATION:
        return bool(label.polygons)
    return bool(label.keypoints)


def geometry_problem(task: Task, label: Label, keypoints: int | None = None) -> str | None:
    """The first thing wrong with the shape of one label for a task, or None when it is usable.

    Args:
        task: the task the label must fit.
        label: the label.
        keypoints: how many points a pose label must have; None leaves the count unchecked.

    Returns:
        ``no_geometry`` (the shape the task needs is missing), ``box_invalid`` (width or height not
        positive, or the box lies entirely outside the image), ``polygon_too_few_points`` (a ring or a hole
        with fewer than 3 points), ``keypoints_count_mismatch`` or ``value_invalid`` (regression: a value that
        is not a finite number); None when the label is fine.
    """
    if not has_geometry(task, label):
        return NO_GEOMETRY
    if task is Task.REGRESSION:
        return None if math.isfinite(float(label.value or 0.0)) else VALUE_INVALID
    if task is Task.DETECTION and label.bbox:
        x, y, w, h = label.bbox[:4]
        if w <= 0 or h <= 0 or x >= 1 or y >= 1 or x + w <= 0 or y + h <= 0:
            return BOX_INVALID
    elif task is Task.SEGMENTATION and any(len(r) < 3 for r in (label.polygons or []) + (label.holes or [])):
        return POLYGON_TOO_FEW_POINTS
    elif task is Task.KEYPOINTS and keypoints is not None and len(label.keypoints or []) != keypoints:
        return KEYPOINTS_COUNT_MISMATCH
    return None


def box_to_segment(task: Task, label: Label) -> bool:
    """Whether a label is a box to segment: an object of a segmentation project with a box and no outline yet.

    Such an object is kept in the project (drawn, imported from a mask the importer cannot read or converted
    from a detection) until "Masks from boxes" (SAM) outlines it; versions and training leave it out, as it
    has no polygon (:func:`geometry_problem` still reports it as ``no_geometry``).

    Args:
        task: the project type.
        label: the label.

    Returns:
        True for a segmentation label with a box and no polygons.
    """
    return task is Task.SEGMENTATION and bool(label.bbox) and not label.polygons


def saved_geometry_problem(task: Task, label: Label, keypoints: int | None = None) -> str | None:
    """The first thing wrong with the shape of a label a project keeps (an edit or an import).

    The same as :func:`geometry_problem`, except that a box to segment (:func:`box_to_segment`) is kept
    when its box is valid.

    Args:
        task: the project type.
        label: the label.
        keypoints: how many points a pose label must have; None leaves the count unchecked.

    Returns:
        The problem code, or None when the project can keep the label.
    """
    if box_to_segment(task, label):
        return geometry_problem(Task.DETECTION, label)
    return geometry_problem(task, label, keypoints)


def common_keypoint_count(labels_by_image: dict[str, list[Label]]) -> int | None:
    """The most common number of points among the pose labels (None when there are none).

    Args:
        labels_by_image: labels per image id.

    Returns:
        The most common count of keypoints, or None when no label has keypoints.
    """
    sizes = Counter(len(lb.keypoints) for items in labels_by_image.values() for lb in items if lb.keypoints)
    return sizes.most_common(1)[0][0] if sizes else None


@dataclass
class LabelCheck:
    """What :func:`validate_labels` found.

    Attributes:
        counts: for every category of ``LABEL_PROBLEMS``: how many labels (``multiple_classes``: how many
            images) have the problem. Every category is present, zero when none.
        examples: for every category with a problem, up to 5 image ids that have it.
        labels: labels examined.
    """

    counts: dict[str, int] = field(default_factory=lambda: dict.fromkeys(LABEL_PROBLEMS, 0))
    examples: dict[str, list[str]] = field(default_factory=dict)
    labels: int = 0

    def add(self, problem: str, image_id: str) -> None:
        """Count one occurrence of ``problem`` on an image.

        Args:
            problem: a category of ``LABEL_PROBLEMS``.
            image_id: the image that has it (kept as an example while fewer than 5 are kept).
        """
        self.counts[problem] += 1
        found = self.examples.setdefault(problem, [])
        if image_id not in found and len(found) < MAX_PROBLEM_EXAMPLES:
            found.append(image_id)

    @property
    def ok(self) -> bool:
        """True when nothing was found.

        Returns:
            Whether every count is zero.
        """
        return not any(self.counts.values())

    def problems(self) -> dict[str, int]:
        """Only the categories that have something, with their counts.

        Returns:
            Category to count, without the categories at zero.
        """
        return {k: v for k, v in self.counts.items() if v}


def validate_labels(
    task: Task,
    labels_by_image: dict[str, list[Label]],
    classes: list[str] | None = None,
    keypoints: int | None = None,
    saved: bool = False,
) -> LabelCheck:
    """Check the content of labels against a task (pure: nothing is changed or written).

    Used wherever labels enter or leave a project (import, sync, data split, training, pre-annotation) so
    they all agree on what is usable. A label counts under ONE geometry problem (see
    :func:`geometry_problem`); the class checks are separate.

    Args:
        task: the task the labels must fit.
        labels_by_image: labels per image id.
        classes: the project's classes; labels naming another class (ignoring case) count as
            ``unknown_class``. None or empty skips that check.
        keypoints: the number of points a pose label must have. None: the most common number among the
            pose labels is taken as the expected one, so labels that differ from it are reported.
        saved: check the labels as the project keeps them (:func:`saved_geometry_problem`: a box to segment
            is fine) instead of as a version uses them.

    Returns:
        The counts and examples per category. For classification ``multiple_classes`` counts the images
        that have more than one distinct class (those keep only the first on import); for regression
        ``repeated_target`` counts the images with two values of one target (the first is kept).
    """
    check = LabelCheck()
    known = {c.lower() for c in classes or []}
    expected = keypoints
    if task is Task.KEYPOINTS and expected is None:
        sizes = Counter(
            len(lb.keypoints) for items in labels_by_image.values() for lb in items if lb.keypoints
        )
        expected = sizes.most_common(1)[0][0] if sizes else None
    for image_id, items in labels_by_image.items():
        for label in items:
            check.labels += 1
            judge = saved_geometry_problem if saved else geometry_problem
            problem = judge(task, label, expected)
            if problem:
                check.add(problem, image_id)
            if known and label.label.lower() not in known:
                check.add(UNKNOWN_CLASS, image_id)
        if task is Task.CLASSIFICATION and len({lb.label.lower() for lb in items}) > 1:
            check.add(MULTIPLE_CLASSES, image_id)
        names = [lb.label.lower() for lb in items]
        if task is Task.REGRESSION and len(set(names)) < len(names):
            check.add(REPEATED_TARGET, image_id)
    return check


@dataclass
class AnnotationSet:
    """Ground truth of a project: labels per image id."""

    task: Task
    classes: list[str]
    images: dict[str, list[Label]]
    source: dict[str, Any]

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            The set as the dict stored in ``annotations.json``.
        """
        return {
            "task": self.task.value,
            "classes": self.classes,
            "source": self.source,
            "images": {k: [lb.as_dict() for lb in v] for k, v in self.images.items()},
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> AnnotationSet:
        """Inverse of :meth:`as_dict`.

        Args:
            data: the content of ``annotations.json``.

        Returns:
            The annotation set.
        """
        images = {k: [Label.from_dict(x) for x in v] for k, v in data.get("images", {}).items()}
        return cls(Task(data["task"]), list(data.get("classes", [])), images, dict(data.get("source", {})))

    def copy(self) -> AnnotationSet:
        """An independent copy of the set, every label copied (see :meth:`Label.copy`).

        Returns:
            The copy.
        """
        images = {k: [lb.copy() for lb in v] for k, v in self.images.items()}
        return AnnotationSet(self.task, list(self.classes), images, copy.deepcopy(self.source))


def annotations_path(project_dir: Path) -> Path:
    """File with the ground truth of a project.

    Args:
        project_dir: the project's folder.

    Returns:
        Path of ``annotations.json`` in it.
    """
    return project_dir / "annotations.json"


_CACHE_SIZE = 8  # projects kept parsed; the least recently read one leaves first
_CACHE: OrderedDict[Path, tuple[int, int, AnnotationSet | None]] = OrderedDict()
_CACHE_GUARD = threading.Lock()
# JSON text of the entry of each image of a cached set (``"<id>": [labels]``), kept with the very list it was
# made from (#1957): a save of one image writes the text of the others again without making it (nor the
# quoted id, #2141) again
_TEXTS: dict[Path, dict[str, tuple[list[Label], str]]] = {}
#: Called after each save of ``annotations.json`` with the project folder, the stamp of the file before the
#: save, the set saved (only to read) and the images it changed (empty when unknown): the index of the image
#: list (#3646).
SaveListener = Callable[[Path, "tuple[int, int] | None", "AnnotationSet", Collection[str]], None]
SAVE_LISTENERS: list[SaveListener] = []


def _signature(path: Path) -> tuple[int, int] | None:
    """Modification time (ns) and size of a file, the key that tells whether it changed.

    Args:
        path: the file.

    Returns:
        ``(mtime_ns, size)``, or None when the file does not exist.
    """
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return info.st_mtime_ns, info.st_size


def _remember(key: Path, signature: tuple[int, int], found: AnnotationSet | None) -> None:
    """Keep a parsed ``annotations.json`` under its signature, dropping the least recently read project.

    Args:
        key: the resolved path of the file.
        signature: its ``(mtime_ns, size)`` when it was read or written.
        found: the parsed set, or None for an empty file.
    """
    with _CACHE_GUARD:
        _CACHE[key] = (*signature, found)
        _CACHE.move_to_end(key)
        while len(_CACHE) > _CACHE_SIZE:
            _TEXTS.pop(_CACHE.popitem(last=False)[0], None)


def _parsed_set(path: Path, data: Any) -> AnnotationSet | None:
    """The set a parsed ``annotations.json`` holds, refusing content of another shape.

    Args:
        path: the file (named in the error).
        data: its parsed content.

    Returns:
        The set, or None for an empty object (no labels yet).

    Raises:
        DamagedFile: the content is not an object with a known ``task`` and labels it can read (read as
            empty, the file would be written back over the labels it no longer shows).
    """
    if data == {}:
        return None
    check_shape(path, data, dict, ("task",))
    try:
        return AnnotationSet.from_dict(data)
    except (KeyError, TypeError, ValueError, AttributeError) as exc:  # a task or a label it does not know
        raise damaged(path, repr(exc)) from exc


def _cached(project_dir: Path) -> AnnotationSet | None:
    """The parsed ``annotations.json``, read from disk only when its time or size changed.

    Args:
        project_dir: the project's folder.

    Returns:
        The shared cached set (callers must not change it), or None when there is no file or it is empty.

    Raises:
        DamagedFile: the file cannot be read or holds something else than labels.
    """
    path = annotations_path(project_dir)
    key = path.resolve()
    signature = _signature(path)
    if signature is None:
        invalidate_annotations(project_dir)
        return None
    with _CACHE_GUARD:
        hit = _CACHE.get(key)
        if hit and hit[:2] == signature:
            _CACHE.move_to_end(key)
            return hit[2]
    # signature taken before reading: a write meanwhile only costs one more read
    found = _parsed_set(path, read_json(path))
    _remember(key, signature, found)
    with _CACHE_GUARD:
        _TEXTS.pop(key, None)  # made from lists that are gone
    return found


def annotations_kept(project_dir: Path) -> bool:
    """Whether :func:`load_annotations_readonly` answers from memory now (no parse of the file).

    Args:
        project_dir: the project's folder.

    Returns:
        True when the parsed set of the current file is kept (or there is no file).
    """
    path = annotations_path(project_dir)
    signature = _signature(path)
    if signature is None:
        return True
    with _CACHE_GUARD:
        hit = _CACHE.get(path.resolve())
    return hit is not None and hit[:2] == signature


def invalidate_annotations(project_dir: Path) -> None:
    """Forget the cached ``annotations.json`` of a project (after this app wrote or removed it).

    Args:
        project_dir: the project's folder.
    """
    with _CACHE_GUARD:
        _CACHE.pop(annotations_path(project_dir).resolve(), None)
        _TEXTS.pop(annotations_path(project_dir).resolve(), None)


def load_annotations(project_dir: Path) -> AnnotationSet | None:
    """Ground truth of a project, or None when there is none.

    The file is parsed once while it does not change; the caller gets its own copy, free to edit it.

    Args:
        project_dir: the project's folder.

    Returns:
        The annotation set, or None when the file does not exist or is empty.
    """
    found = _cached(project_dir)
    return found.copy() if found else None


def load_annotations_readonly(project_dir: Path) -> AnnotationSet | None:
    """Like :func:`load_annotations`, without the copy: for callers that only read (counts, grid pages).

    Args:
        project_dir: the project's folder.

    Returns:
        The shared annotation set, which must NOT be modified, or None when there is none.
    """
    return _cached(project_dir)


_annotation_lock_for = folder_lock_registry()


def annotations_lock(project_dir: Path) -> threading.RLock:
    """Lock to hold around a read-modify-write of a project's ``annotations.json``.

    Every writer (review apply, sync, pre-annotation, accept, image deletion, imports) takes it, so a
    change made by one is never lost by another that read the file before it.

    Args:
        project_dir: the project's folder.

    Returns:
        The same lock for the same folder every time.
    """
    return _annotation_lock_for(Path(project_dir))


def revision(labels: list[Label]) -> str:
    """Revision of the labels of one image: changes whenever any field of any label changes.

    Args:
        labels: the labels of the image, in their stored order.

    Returns:
        The first 16 hex digits of the SHA-256 of their JSON form.
    """
    body = json.dumps([lb.as_dict() for lb in labels], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]


def save_annotations(
    project_dir: Path, annotations: AnnotationSet, handed_over: bool = False, changed: Collection[str] = ()
) -> None:
    """Save the ground truth of a project (stamps ``source.saved``).

    The cache keeps the set built from the dict just written, so the next read does not parse the file
    again (#1009); the dict holds copies, so the caller may go on changing ``annotations``.

    With ``handed_over`` the caller gives the set away (it never changes it again), and every list of labels
    it shares with the cached set is unchanged (:func:`activelabel.annotations.edit.save_image_labels`
    replaces the list of one image). The set itself is then kept, and the JSON text of the lists already
    written is reused, so saving one image of a big project does not serialize every label again (#1957).
    The file is still written whole and atomically, in the same format.

    Args:
        project_dir: the project's folder.
        annotations: the set to write; its ``source`` gets the time of the save.
        handed_over: the caller gives ``annotations`` away and shares only unchanged lists with the cache.
        changed: with ``handed_over``, the only images whose list may differ from the cached one: the text of
            the others is taken as it is, without a pass over every image (#2141).
    """
    annotations.source = {**annotations.source, "saved": now()}
    path = annotations_path(project_dir)
    key = path.resolve()
    before = _signature(path)
    texts: dict[str, tuple[list[Label], str]] = {}
    data: dict[str, Any] = {}
    try:
        if handed_over:
            texts = _texts_of(key, annotations.images, changed)
            write_text(path, _annotations_text(path, annotations, texts))
        else:
            data = annotations.as_dict()
            write_json(path, data, indent=None)  # compact: faster (#902)
    except BaseException:
        invalidate_annotations(project_dir)
        raise
    signature = _signature(path)
    if signature is None:
        invalidate_annotations(project_dir)
        return
    if handed_over:
        kept = annotations
    else:
        kept = AnnotationSet.from_dict(data)  # the labels in ``data`` are already copies
        kept.source = copy.deepcopy(kept.source)  # ``data`` shares the source with ``annotations``
    _remember(key, signature, kept)
    with _CACHE_GUARD:
        _TEXTS[key] = texts  # none after a save of a set the caller keeps: its lists may still change
    for listener in SAVE_LISTENERS:
        listener(project_dir, before, kept, changed if handed_over else ())


def _texts_of(
    key: Path, images: dict[str, list[Label]], changed: Collection[str] = ()
) -> dict[str, tuple[list[Label], str]]:
    """The JSON text of the entry of each image, made again only for a list not written before.

    Args:
        key: the resolved path of ``annotations.json``.
        images: the labels of each image, as they are saved.
        changed: the only images whose list may have changed, when the caller knows them; used only when
            the texts kept cover exactly the other images.

    Returns:
        image id -> (its list, the JSON text of its entry: the quoted id, ``: `` and the list).
    """
    with _CACHE_GUARD:
        known = _TEXTS.get(key, {})
    if changed and known and (images.keys() ^ known.keys()) <= set(changed):
        updated = dict(known)
        for image_id in changed:
            updated.pop(image_id, None)
            if image_id in images:
                updated[image_id] = _entry(image_id, images[image_id])
        return updated
    out: dict[str, tuple[list[Label], str]] = {}
    for image_id, labels in images.items():
        kept = known.get(image_id)
        if kept is not None and kept[0] is labels:
            out[image_id] = kept
        else:
            out[image_id] = _entry(image_id, labels)
    return out


def _entry(image_id: str, labels: list[Label]) -> tuple[list[Label], str]:
    """The list of one image with the JSON text of its entry in ``annotations.json``.

    Args:
        image_id: the image.
        labels: its labels.

    Returns:
        ``(labels, '"<id>": [...]')``.
    """
    text = json.dumps([lb.as_dict() for lb in labels], ensure_ascii=False)
    return labels, f"{json.dumps(image_id, ensure_ascii=False)}: {text}"


def _annotations_text(
    path: Path, annotations: AnnotationSet, texts: dict[str, tuple[list[Label], str]]
) -> str:
    """The content of ``annotations.json``, the same text :func:`write_json` gives for ``as_dict()``.

    Args:
        path: the file (for its format version, :func:`activelabel.core.storage.stamped`).
        annotations: the set.
        texts: the JSON text of the entry of each image (:func:`_texts_of`).

    Returns:
        The JSON text.
    """
    head = stamped(
        path, {"task": annotations.task.value, "classes": annotations.classes, "source": annotations.source}
    )
    images = ", ".join([texts[image_id][1] for image_id in annotations.images])
    return f'{json.dumps(head, ensure_ascii=False)[:-1]}, "images": {{{images}}}}}'
