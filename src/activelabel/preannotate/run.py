"""Pre-annotation: labels made by a saved model, to be reviewed by a person (see docs/PREANNOTATE.md).

A pre-annotated label is an ordinary label with a ``score`` (the model's confidence) and the
``model`` that made it (``m1``…). A predicted regression value (#712) has no confidence: it is the
``value`` of its target with only the ``model`` (see :func:`activelabel.labels.model.is_preannotation`). It
stays a pre-annotation until a person reviews it: anything that comes back from CVAT or FiftyOne replaces it,
accepting it (:func:`activelabel.annotations.review.accept_preannotations`) keeps it as it is but marks it
reviewed (score and model removed) and rejecting it (``reject_preannotations``) removes it.
Dataset versions ignore pre-annotations, so a pre-annotation never trains a model by accident.

Rules that keep people's work safe:

- a pre-annotation never replaces a label made by a person;
- ``unlabeled`` fills only images that are not annotated (an image reviewed as empty is annotated);
  ``unreviewed`` redoes only images whose labels are all pre-annotations (for example with a better model).

A regression image is reviewed value by value (the Images screen accepts or rejects each suggestion): it
waits for review while ANY of its values is a prediction, and redoing it replaces only the predicted values,
never a value typed or accepted by a person.
"""

from __future__ import annotations

import builtins
import threading
import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from activelabel.annotations.suggestion_tracks import link_suggestions
from activelabel.core.constants import ACTIVE, QUEUED, UNFINISHED
from activelabel.core.errors import CodedError, NotFoundError, RecordNotFound
from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import RACY_NANOSECONDS, file_stamp, now, read_json, write_json
from activelabel.datasets.plan import common_count
from activelabel.images.manifest import Manifest
from activelabel.labels.geometry import box_iou, label_box, rings_box
from activelabel.labels.model import (
    AnnotationSet,
    Label,
    annotations_lock,
    annotations_path,
    geometry_problem,
    has_pending,
    is_preannotation,
    load_annotations,
    load_annotations_readonly,
    save_annotations,
)
from activelabel.labels.outlines import pixel_edge_outlines
from activelabel.labels.tasks import Task
from activelabel.preannotate import signals
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore
from activelabel.workspace.tasks_store import jobs as task_jobs

SCOPES = ("unlabeled", "unreviewed")
MAX_SELECTION = 20000  # images one pre-annotation of a selection may take
#: Kinds of task a model can pre-annotate now (segmentation masks become polygons: see ``mask_labels``;
#: oriented boxes of an own model, four-point polygons; regression models predict values, #712).
KINDS = ("classification", "detection", "keypoints", "instance", "obb", "semantic", "regression")
#: The project type whose labels each kind of model makes.
KIND_TASK = {
    "classification": Task.CLASSIFICATION,
    "detection": Task.DETECTION,
    "keypoints": Task.KEYPOINTS,
    "instance": Task.SEGMENTATION,
    "obb": Task.SEGMENTATION,  # oriented boxes: polygons (a project has no rotated-box shape)
    "semantic": Task.SEGMENTATION,
    "regression": Task.REGRESSION,
}
MIN_REGION = 0.0002  # a mask region smaller than this share of the image is noise, not an object
SAME_OBJECT_IOU = 0.5  # a new box over a reviewed box of its class (this much overlap) repeats it
SIMPLIFY = 0.004  # polygon simplification: tolerance as a share of the region's perimeter (min. 1 pixel)

_lock = folder_lock_registry()
#: :func:`task_counts` per project folder, with the stamps of the files they were counted from (#1810)
_COUNTS: dict[Path, tuple[tuple[tuple[int, int] | None, ...], builtins.list[dict[str, Any]]]] = {}
_COUNTS_LOCK = threading.Lock()
MAX_CACHED_COUNTS = 32  # projects whose counts are kept (the last counted)


def image_state(images: dict[str, list[Label]], image_id: str) -> str:
    """``none`` (not in the annotations), ``pre`` (only pre-annotations) or ``human``.

    An image listed with no labels is ``human``: a person reviewed it and found nothing (a background
    image); it is never pre-annotated again. An image is ``pre`` while any of its labels is a pre-annotation,
    even when a person already accepted some of them (#1806): a suggestion is never ground truth, so a
    partly reviewed image is not reviewed.

    Args:
        images: image id -> its labels (the annotations of the project).
        image_id: the image to look up.

    Returns:
        The state of the image.
    """
    if image_id not in images:
        return "none"
    return "pre" if has_pending(images[image_id]) else "human"


def fillable(images: dict[str, list[Label]], image_id: str, scope: str) -> bool:
    """Whether a pre-annotation with ``scope`` may fill the image.

    ``unlabeled`` fills what every screen calls "Not annotated": an image that is not in the annotations. An
    image listed with no objects was reviewed and found empty, so it counts as annotated (#2720) and is never
    filled. ``unreviewed`` fills the images that only have suggestions.

    Args:
        images: image id -> its labels (the annotations of the project).
        image_id: the image to look up.
        scope: ``unlabeled`` or ``unreviewed``.

    Returns:
        True when the scope may write labels on the image.
    """
    if scope == "unreviewed":
        return image_state(images, image_id) == "pre"
    return image_id not in images


def annotated_ids(images: dict[str, list[Label]], ids: Iterable[str]) -> set[str]:
    """Ids (among ``ids``) of the annotated images: what "annotated" means on every screen (#2720).

    An image is annotated when a person made its labels or reviewed it and found no objects (the ones
    :func:`empty_ids` lists, a subset of these). An image with any pre-annotation waits for review and is
    not counted, even when some of its labels were accepted.

    Args:
        images: Labels per image id (``AnnotationSet.images``).
        ids: The image ids to look at.

    Returns:
        The ids with a label made by a person, or listed with no objects.
    """
    return {i for i in ids if image_state(images, i) == "human"}


def empty_ids(images: dict[str, list[Label]], ids: Iterable[str]) -> set[str]:
    """Ids (among ``ids``) of the images listed in the annotations with no objects (reviewed, empty).

    Args:
        images: Labels per image id (``AnnotationSet.images``).
        ids: The image ids to look at.

    Returns:
        The ids listed with an empty label list.
    """
    return {i for i in ids if i in images and not images[i]}


def decode_mask(mask: dict[str, Any]) -> Any:
    """Boolean 2-D array of a run-length mask (``size`` ``[h, w]``, alternating ``counts``, zeros first).

    Args:
        mask: ``{"size": [height, width], "counts": [run lengths]}``.

    Returns:
        The array of shape ``(height, width)``, true where the mask is set.

    Raises:
        CodedError: the runs do not add up to ``height * width``.
    """
    height, width = mask["size"]
    values = np.arange(len(mask["counts"])) % 2 == 1
    flat = np.repeat(values, mask["counts"])
    if flat.size != height * width:
        raise CodedError("preannotate_mask_size", "A mask does not fit its size.")
    return flat.reshape(height, width)


def mask_polygons(
    mask: Any, min_region: float = MIN_REGION, simplify: float = SIMPLIFY
) -> list[list[list[float]]]:
    """Outer outlines of the regions of a boolean mask as relative rings (holes are not kept).

    The outlines follow the pixel edges (pixel ``i`` covers ``[i, i + 1]``), the convention of CVAT and COCO:
    a ring rasterized back with pycocotools or the training workers gives the same pixels. Regions below
    ``min_region`` of the image are dropped and every outline is simplified (Douglas-Peucker, tolerance
    ``simplify`` of its perimeter, at least 1 pixel).

    Args:
        mask: a boolean 2-D array.
        min_region: smallest region kept, as a share of the image (0: regions of 2 pixels or more).
        simplify: simplification tolerance, as a share of each outline's perimeter (0: 1 pixel).

    Returns:
        One ring per region: points ``[x, y]`` relative to the width and height (0..1), at least 3 each (a
        region whose simplified outline has fewer points, a thin line of pixels, is dropped).
    """
    height, width = mask.shape
    rings = []
    for outline in pixel_edge_outlines(mask):
        if cv2.contourArea(outline) < max(2.0, min_region * width * height):
            continue
        tolerance = max(1.0, simplify * cv2.arcLength(outline, True))
        points = cv2.approxPolyDP(outline, tolerance, True).reshape(-1, 2)
        if len(points) >= 3:
            rings.append([[round(float(x) / width, 6), round(float(y) / height, 6)] for x, y in points])
    return rings


def mask_labels(
    items: list[dict[str, Any]], min_region: float = MIN_REGION, simplify: float = SIMPLIFY
) -> list[Label]:
    """Labels from the predictions of a segmentation model (``mask`` in each item, others as they are).

    An item with a box is one object (an instance): all the regions of its mask are its rings. An
    item without a box (the mask of a whole class, from a semantic model) becomes one object per
    region. Items whose mask has no region left are dropped.

    Args:
        items: predictions as dicts (``label`` and ``score``/``model``/``bbox``; ``mask`` is optional).
        min_region: smallest region kept, as a share of the image (see :func:`mask_polygons`).
        simplify: outline simplification, as a share of the perimeter (see :func:`mask_polygons`).

    Returns:
        The labels: an item without ``mask`` is converted as it is, the others get polygons and a box
        computed from the mask.

    Raises:
        ValueError: a mask does not fit its size.
    """
    out: list[Label] = []
    for item in items:
        if "mask" not in item:
            out.append(Label.from_dict(item))
            continue
        rings = mask_polygons(decode_mask(item["mask"]), min_region, simplify)
        if not rings:
            continue
        common = {"score": item.get("score"), "model": item.get("model")}
        if item.get("bbox"):
            out.append(Label(item["label"], bbox=rings_box(rings), polygons=rings, **common))
        else:
            out += [Label(item["label"], bbox=rings_box([r]), polygons=[r], **common) for r in rings]
    return out


def project_keypoints(project_dir: Path) -> int | None:
    """Points per object most pose labels of the project have (None when there are none).

    Args:
        project_dir: folder of the project (only labels made by people are counted).

    Returns:
        The most frequent number of points, or None.
    """
    annotations = load_annotations(project_dir)
    labels = (lb for items in (annotations.images if annotations else {}).values() for lb in items)
    return common_count(len(lb.keypoints or []) for lb in labels if not is_preannotation(lb))


def fits(kind: str, project_task: Task) -> bool:
    """True when a model of this kind makes the labels a project of this type uses.

    Args:
        kind: the kind of model (one of ``KINDS``).
        project_task: the type of the project.

    Returns:
        Whether the kind maps to that project type.
    """
    return KIND_TASK.get(kind) is project_task


def targets(
    project_dir: Path,
    task_id: int | None,
    scope: str,
    job: int | None = None,
    images: list[str] | None = None,
) -> list[str]:
    """Active images a pre-annotation with ``scope`` fills: of a task, a job, every task or a selection.

    Args:
        project_dir: folder of the project.
        task_id: id of the task; ``None`` for every task (#1809).
        scope: ``unlabeled`` (images without reviewed labels or suggestions, see :func:`fillable`) or
            ``unreviewed`` (images with only pre-annotations).
        job: number (1-based) of a job of the task, ``None`` for the whole task.
        images: the images of a selection (the gallery's, #1809) instead of a task: no ``task_id`` or ``job``.

    Returns:
        The image ids, in the task's order (the tasks' order for every task, each image once; the selection's
        order for a selection).

    Raises:
        CodedError: ``scope_invalid``, ``task_not_found``, ``job_not_found``, ``task_required``,
            ``selection_alone`` or ``selection_too_large``.
    """
    if scope not in SCOPES:
        raise CodedError(
            "scope_invalid", f"The images must be one of: {', '.join(SCOPES)}.", scopes=list(SCOPES)
        )
    tasks = TaskStore(project_dir).load()
    if images is not None:
        if task_id is not None or job is not None:
            raise CodedError("selection_alone", "A selection of images takes no task or job.")
        if len(images) > MAX_SELECTION:
            raise CodedError("selection_too_large", "Too many images in the selection.", limit=MAX_SELECTION)
        ordered = list(dict.fromkeys(images))
    elif task_id is None:
        if job is not None:
            raise CodedError("task_required", "Give the task of the job.")
        ordered = list(dict.fromkeys(i for t in tasks for i in t.images))
    else:
        task = next((t for t in tasks if t.id == task_id), None)
        if task is None:
            raise NotFoundError("task_not_found", "This task does not exist.", task=task_id)
        ordered = task.images
        if job is not None:
            chosen = next((j for j in task_jobs(task) if j.n == job), None)
            if chosen is None:
                raise NotFoundError("job_not_found", "This job does not exist.", job=job)
            ordered = chosen.image_ids
    manifest = Manifest(project_dir).load()
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    return [
        i for i in ordered if i in manifest and manifest[i].status == ACTIVE and fillable(labels, i, scope)
    ]


def selection_counts(project_dir: Path, images: list[str]) -> dict[str, int]:
    """What a pre-annotation of a selection of images would fill, per scope.

    Args:
        project_dir: folder of the project.
        images: the selected image ids.

    Returns:
        ``{images, unlabeled, unreviewed}``: the active images among them, and those each scope fills.

    Raises:
        CodedError: ``selection_too_large`` (from :func:`targets`).
    """
    active = targets(project_dir, None, "unlabeled", None, images)
    every = targets(project_dir, None, "unreviewed", None, images)
    manifest = Manifest(project_dir).load()
    return {
        "images": sum(1 for i in dict.fromkeys(images) if i in manifest and manifest[i].status == ACTIVE),
        "unlabeled": len(active),
        "unreviewed": len(every),
    }


def _counts_stamp(project_dir: Path) -> tuple[tuple[int, int] | None, ...] | None:
    """The stamps of the files :func:`task_counts` reads, or None when one of them was just written.

    Every write of the annotations, of the list of images or of the tasks changes a stamp, so the counts
    are made again after any change that can move them. A file written in the last two seconds is not
    trusted (``RACY_NANOSECONDS``: a second write in the same tick of the file clock could keep its stamp).

    Args:
        project_dir: folder of the project.

    Returns:
        ``(mtime in nanoseconds, size)`` of ``annotations.json``, ``images.json`` and ``tasks.json`` (None for
        a file that does not exist), or None when the counts must not be kept.
    """
    files = (annotations_path(project_dir), project_dir / "images.json", project_dir / "tasks.json")
    stamps = tuple(file_stamp(f) for f in files)
    recent = time.time_ns() - RACY_NANOSECONDS
    return None if any(s is not None and s[0] > recent for s in stamps) else stamps


def task_counts(project_dir: Path) -> list[dict[str, Any]]:
    """Per task: active images, images without labels and images with only pre-annotations.

    The counts are kept while the annotations, the images and the tasks stay as they are (#1810: the
    pre-annotation tab asks for them each time it opens); any write to one of them counts them again.

    Args:
        project_dir: folder of the project.

    Returns:
        One dict per task with ``id``, ``name``, ``images``, ``unlabeled``, ``unreviewed``, the
        ``models`` (sorted) that made its pre-annotations and, for a task of several jobs, its ``jobs``
        (``n``, ``first``, ``last`` and the same counts).
    """
    key = project_dir.resolve()
    stamp = _counts_stamp(project_dir)
    with _COUNTS_LOCK:
        hit = _COUNTS.get(key)
    if stamp is not None and hit is not None and hit[0] == stamp:
        return [{**c, "models": list(c["models"])} for c in hit[1]]
    out = _count_tasks(project_dir)
    if stamp is not None:
        with _COUNTS_LOCK:
            _COUNTS.pop(key, None)
            _COUNTS[key] = (stamp, [{**c, "models": list(c["models"])} for c in out])
            while len(_COUNTS) > MAX_CACHED_COUNTS:
                _COUNTS.pop(next(iter(_COUNTS)))
    return out


def _count_tasks(project_dir: Path) -> list[dict[str, Any]]:
    """The counts of :func:`task_counts`, made from the files.

    Args:
        project_dir: folder of the project.

    Returns:
        One dict per task (see :func:`task_counts`).
    """
    manifest = Manifest(project_dir).load()
    annotations = load_annotations_readonly(project_dir)
    images = annotations.images if annotations else {}
    out = []
    for task in TaskStore(project_dir).load():
        active = [i for i in task.images if i in manifest and manifest[i].status == ACTIVE]
        states = ["none" if fillable(images, i, "unlabeled") else image_state(images, i) for i in active]
        models = sorted(
            {lb.model for i in active for lb in images.get(i, []) if is_preannotation(lb) and lb.model}
        )
        entry = {
            "id": task.id,
            "name": task.name,
            "images": len(active),
            "unlabeled": states.count("none"),
            "unreviewed": states.count("pre"),
            "models": models,
        }
        chunks = task_jobs(task)
        if len(chunks) > 1:  # a task in several jobs lets a run take one of them (#1809)
            state_of = dict(zip(active, states, strict=True))
            entry["jobs"] = [_job_counts(job, state_of) for job in chunks]
        out.append(entry)
    return out


def _job_counts(job: Any, state_of: dict[str, str]) -> dict[str, int]:
    """The counts of one job of a task.

    Args:
        job: the job (:class:`activelabel.workspace.tasks_store.TaskJob`).
        state_of: active image id -> its state (``none``, ``pre`` or reviewed).

    Returns:
        ``{n, first, last, images, unlabeled, unreviewed}``, counting only the active images.
    """
    states = [state_of[i] for i in job.image_ids if i in state_of]
    return {
        "n": job.n,
        "first": job.first,
        "last": job.last,
        "images": len(states),
        "unlabeled": states.count("none"),
        "unreviewed": states.count("pre"),
    }


def covered(task: Task, label: Label, reviewed: list[Label]) -> bool:
    """Whether a reviewed label of the image already says what a new pre-annotation says.

    Args:
        task: the task of the project.
        label: the model's new label.
        reviewed: the labels of the image a person made or accepted.

    Returns:
        Classification and regression: a reviewed label of that class or target is there. Objects: a
        reviewed object of the same class overlaps it with an IoU of at least :data:`SAME_OBJECT_IOU`.
    """
    same = [lb for lb in reviewed if lb.label == label.label]
    if task in (Task.CLASSIFICATION, Task.REGRESSION) or not same:
        return bool(same)
    box = label_box(label)
    if box is None:
        return False
    return any((other := label_box(lb)) is not None and box_iou(box, other) >= SAME_OBJECT_IOU for lb in same)


def pending_by_model(images: dict[str, list[Label]], ids: Iterable[str]) -> dict[str, int]:
    """How many images wait for review of the pre-annotations of each model.

    Args:
        images: image id -> its labels (the annotations of the project).
        ids: the images to count (the active ones).

    Returns:
        ``{model tag ("m3"): images with at least one of its pre-annotations}``.
    """
    out: dict[str, int] = {}
    for image_id in ids:
        for tag in {lb.model for lb in images.get(image_id, []) if is_preannotation(lb) and lb.model}:
            out[tag] = out.get(tag, 0) + 1
    return out


def at_limit(predictions: dict[str, list[Label]], limit: int | None) -> int:
    """How many images got as many labels as the run could keep, so the limit may have cut some off (#1809).

    Args:
        predictions: image id -> the model's labels.
        limit: the run's ``max_detections`` (``None`` for a kind that has none).

    Returns:
        The number of images with at least ``limit`` labels; 0 without a limit.
    """
    if not limit:
        return 0
    return sum(1 for labels in predictions.values() if len(labels) >= limit)


def apply_predictions(
    project_dir: Path,
    project: Project,
    predictions: dict[str, list[Label]],
    scope: str,
    keep: Iterable[str] | None = None,
    settled: dict[str, bool] | None = None,
    before_save: Callable[[dict[str, int], dict[str, list[Label] | None]], None] | None = None,
) -> dict[str, int]:
    """Write a model's labels, never over a person's labels.

    Images that changed since the run started are skipped: with ``unlabeled`` an image a person
    labeled (or reviewed as empty) meanwhile, with ``unreviewed`` an image reviewed in full meanwhile, and an
    image deleted or excluded meanwhile. Only labels of the project's CURRENT classes and
    with the shape its task needs are kept, and only of the classes chosen for the run; the others are
    counted, not written. The labels a person typed or accepted stay as they are and the old pre-annotations
    are replaced; a new label that repeats a reviewed one is not written (see :func:`covered`). The suggested
    boxes of the videos of the frames written are then linked into tracks in the same write
    (:func:`activelabel.annotations.suggestion_tracks.link_suggestions`); the other videos stay as they are.

    Args:
        project_dir: folder of the project.
        project: the project (its type and classes).
        predictions: image id -> the model's labels (each with a ``score``).
        scope: ``unlabeled`` or ``unreviewed``: what the run was allowed to fill.
        keep: the classes chosen for the run (``None``: every class of the project).
        settled: filled, when given, with image id -> whether a suggestion waits on the image after the
            write, for every image of ``predictions``: what the write really left, after the filters (#4523).
        before_save: called with the counts and image id -> its labels as the write leaves them (None: not
            in the annotations), for every image of ``predictions``, right before the labels are saved: the
            caller keeps the chunk so a stop between the labels and its marks loses nothing (#4554).

    Returns:
        ``{"images": written, "objects": labels written, "skipped": images left as they were,
        "empty": images the model found nothing in, "dropped_class": labels of a class the project does
        not have, "dropped_unchosen": labels of a class not chosen for the run, "dropped_geometry": labels
        without the shape of the task, "kept_reviewed": labels not written because a reviewed label already
        covers them, "replaced": old pre-annotations removed (an ``unreviewed`` run replaces them, also when
        the new model finds nothing)}``.
    """
    manifest = Manifest(project_dir).load()
    with annotations_lock(project_dir):
        annotations = load_annotations(project_dir) or AnnotationSet(
            project.task, list(project.classes), {}, {}
        )
        classes = set(project.classes)
        chosen = classes if keep is None else classes & set(keep)
        counts = {
            "images": 0,
            "objects": 0,
            "skipped": 0,
            "empty": 0,
            "dropped_class": 0,
            "dropped_unchosen": 0,
            "dropped_geometry": 0,
            "kept_reviewed": 0,
            "replaced": 0,
        }
        order = {name: i for i, name in enumerate(project.classes)}
        videos: set[str] = set()  # the videos of the frames written: only those are linked (#4479)
        for image_id, labels in predictions.items():
            gone = image_id not in manifest or manifest[image_id].status != ACTIVE
            if gone or not fillable(annotations.images, image_id, scope):
                counts["skipped"] += 1
                continue
            if manifest[image_id].video:
                videos.add(manifest[image_id].video)
            # an image waiting for review can hold labels a person already accepted: they stay
            before = annotations.images.get(image_id, [])
            reviewed = [lb for lb in before if not is_preannotation(lb)]
            counts["replaced"] += len(before) - len(reviewed)  # the old suggestions always go (#1808)
            kept = []
            for lb in labels:
                if not is_preannotation(lb):
                    continue
                if lb.label not in classes:
                    counts["dropped_class"] += 1
                elif lb.label not in chosen:
                    counts["dropped_unchosen"] += 1
                elif geometry_problem(project.task, lb):
                    counts["dropped_geometry"] += 1
                elif covered(project.task, lb, reviewed):
                    counts["kept_reviewed"] += 1
                else:
                    kept.append(lb)
            if kept:
                merged = reviewed + kept
                if project.task is Task.REGRESSION:  # the values in the order of the targets
                    merged.sort(key=lambda lb: order.get(lb.label, len(order)))
                annotations.images[image_id] = merged
                counts["images"] += 1
                counts["objects"] += len(kept)
            else:
                if reviewed or (image_id in annotations.images and not before):
                    # the old predicted values go; an image listed with no objects stays listed
                    annotations.images[image_id] = reviewed
                else:
                    annotations.images.pop(image_id, None)  # an old pre-annotation goes, nothing replaces it
                counts["empty"] += 1
        if settled is not None:
            settled.update({i: has_pending(annotations.images.get(i, [])) for i in predictions})
        active = (record for record in manifest.values() if record.status == ACTIVE)
        if videos:
            link_suggestions(annotations.images, active, project.task, videos)
        if before_save is not None:
            before_save(dict(counts), {i: annotations.images.get(i) for i in predictions})
        save_annotations(project_dir, annotations)
    return counts


def unreviewed_images(project_dir: Path, task_id: int | None = None) -> list[str]:
    """Active images whose labels are all pre-annotations (of one task, or of the project).

    Args:
        project_dir: folder of the project.
        task_id: the task to look at (None = the whole project).

    Returns:
        The image ids.

    Raises:
        CodedError: ``task_not_found`` (from :func:`targets`) for an unknown ``task_id``.
    """
    if task_id is not None:
        return targets(project_dir, task_id, "unreviewed")
    manifest = Manifest(project_dir).load()
    annotations = load_annotations(project_dir)
    images = annotations.images if annotations else {}
    return [
        i
        for i in images
        if i in manifest and manifest[i].status == ACTIVE and image_state(images, i) == "pre"
    ]


class RunNotFound(RecordNotFound):
    """No pre-annotation run with this number."""

    KIND = ("preannotation_not_found", "This pre-annotation does not exist.")


class PreannotationStore:
    """Pre-annotation runs of a project: ``preannotations.json``."""

    def __init__(self, project_dir: Path) -> None:
        """Point the store at ``<project_dir>/preannotations.json``.

        Args:
            project_dir: folder of the project.
        """
        self.file = project_dir / "preannotations.json"
        self._lock = _lock(self.file)

    def _read(self) -> dict[str, Any]:
        """The stored data.

        Returns:
            ``{"next": number of the next run, "runs": [...]}`` (a fresh one when nothing is stored).
        """
        return dict(read_json(self.file, {"next": 1, "runs": []}) or {"next": 1, "runs": []})

    def list(self) -> builtins.list[dict[str, Any]]:
        """Runs, newest first.

        Returns:
            Every run, by descending number.
        """
        return sorted(self._read()["runs"], key=lambda r: r["number"], reverse=True)

    def get(self, number: int) -> dict[str, Any]:
        """One run.

        Args:
            number: the run number.

        Returns:
            A copy of the run.

        Raises:
            RunNotFound: unknown number.
        """
        for run in self._read()["runs"]:
            if run["number"] == number:
                return dict(run)
        raise RunNotFound(number)

    def create(self, **fields: Any) -> dict[str, Any]:
        """Store a new queued run.

        Args:
            **fields: the fields of the run (they may override the defaults ``status``, ``created``,
                ``done``, ``total`` and ``error``).

        Returns:
            The stored run, with its new ``number``.
        """
        with self._lock:
            data = self._read()
            number = int(data.get("next", 1))
            run = {
                "number": number,
                "status": QUEUED,
                "created": now(),
                "done": 0,
                "total": 0,
                "error": "",
                **fields,
            }
            data["runs"] = [*data["runs"], run]
            data["next"] = number + 1
            write_json(self.file, data)
        return run

    def update(self, number: int, **fields: Any) -> dict[str, Any]:
        """Change fields of a run.

        Args:
            number: the run number.
            **fields: the fields to set (``number`` and ``created`` are never changed).

        Returns:
            A copy of the updated run.

        Raises:
            RunNotFound: unknown number.
        """
        with self._lock:
            data = self._read()
            for run in data["runs"]:
                if run["number"] == number:
                    run.update({k: v for k, v in fields.items() if k not in ("number", "created")})
                    write_json(self.file, data)
                    return dict(run)
        raise RunNotFound(number)

    def forget_model(self, model: int) -> builtins.list[int]:
        """Remove the finished runs of a deleted model with their log and confidence summaries (#1828).

        Their labels stay on the images (they name the model, not the run) until they are reviewed; only
        the history and the files that offer the model's confidence again (Annotate > Rounds) go.

        Args:
            model: Number of the deleted model.

        Returns:
            The numbers of the runs removed (a queued or running run is kept: the model cannot be deleted
            while one exists).
        """
        with self._lock:
            data = self._read()
            gone = [
                int(r["number"])
                for r in data["runs"]
                if r.get("model") == model and r.get("status") not in UNFINISHED
            ]
            if gone:
                data["runs"] = [r for r in data["runs"] if int(r["number"]) not in gone]
                write_json(self.file, data)
        for number in gone:
            log_path(self.file.parent, number).unlink(missing_ok=True)
            signals.path(self.file.parent, number).unlink(missing_ok=True)
        return gone


def log_path(project_dir: Path, number: int) -> Path:
    """The log of a pre-annotation run.

    Args:
        project_dir: Folder of the project.
        number: Number of the run.

    Returns:
        ``<project>/preannotations/p<number>.log`` (it may not exist).
    """
    return project_dir / signals.FOLDER / f"p{number}.log"
