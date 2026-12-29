"""Distributions of the annotations of a project: class balance, objects per image, box sizes (#623).

Pure numbers from ``annotations.json`` and the manifest (no FiftyOne): the Curation step and the preview of
the split show them as bars, and the FiftyOne App has the same charts in its Histograms panel.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Collection
from typing import Any

import numpy as np

from activelabel.annotations.in_progress import in_progress_ids
from activelabel.core.constants import ACTIVE
from activelabel.images.filters import AREA_BUCKETS, COUNT_BUCKETS
from activelabel.images.manifest import Manifest
from activelabel.labels.model import AnnotationSet, has_pending
from activelabel.labels.tasks import Task

#: Tasks whose objects have a box (the box sizes are shown for them).


def _count_histogram(counts: list[int]) -> list[dict[str, Any]]:
    """Images per bucket of ``COUNT_BUCKETS``.

    Args:
        counts: number of objects of every image.

    Returns:
        ``[{"key", "min", "max", "images"}]``, one entry per bucket (``max`` None = no limit).
    """
    values = np.asarray(counts, dtype=int)
    out = []
    for key, low, high in COUNT_BUCKETS:
        inside = values >= low if high is None else (values >= low) & (values <= high)
        out.append({"key": key, "min": low, "max": high, "images": int(inside.sum())})
    return out


def _area_histogram(areas: list[float]) -> list[dict[str, Any]]:
    """Boxes per bucket of ``AREA_BUCKETS``.

    Args:
        areas: relative area (0 to 1) of every box.

    Returns:
        ``[{"key", "below", "objects"}]``, one entry per bucket (``below`` None = no limit).
    """
    values = np.asarray(areas, dtype=float)
    out = []
    low = -1.0
    for key, high in AREA_BUCKETS:
        inside = values >= low if high is None else (values >= low) & (values < high)
        out.append({"key": key, "below": high, "objects": int(inside.sum())})
        low = high if high is not None else low
    return out


def _by_objects(row: dict[str, Any]) -> tuple[int, str]:
    """Sort key of a class row: most objects first, then by name.

    Args:
        row: ``{"name", "objects", "images"}``.

    Returns:
        The key.
    """
    return -int(row["objects"]), str(row["name"])


def distributions(
    annotations: AnnotationSet | None,
    manifest: Manifest,
    classes: list[str],
    task: Task,
    image_ids: Collection[str] | None = None,
) -> dict[str, Any]:
    """Class balance, objects per image and box sizes of the active images.

    Excluded images are left out, and so are the images with a pre-annotation to review (counted apart in
    ``preannotated``: their labels are not ground truth yet) and the images in progress in the annotator
    (counted apart in ``in_progress``: not complete yet, #3671). "Annotated" counts the images listed in the
    annotations, with objects or reviewed with none (#2720). Classification counts images per class only
    (one class per image) and regression has no classes, so neither has the object histograms.

    Args:
        annotations: the ground truth of the project, or None when there is none yet.
        manifest: images of the project.
        classes: classes of the project (listed even when they have no object).
        task: task of the project.
        image_ids: keep only these images (a part of a dataset version); None keeps every active image.

    Returns:
        ``{"task", "single_class", "images", "annotated", "preannotated", "in_progress",
        "without_annotations", "classes": [{"name", "objects", "images"}] (most objects first),
        "objects_per_image": [...] or None, "box_area": [...] or None, "boxes"}``.
    """
    keep = None if image_ids is None else set(image_ids)
    active = [r.id for r in manifest.all() if r.status == ACTIVE and (keep is None or r.id in keep)]
    labels = annotations.images if annotations else {}
    drawing = in_progress_ids(manifest.project_dir, labels, active)
    caps = task.capabilities  # what the task is made of lives in one place (#1915)
    regression = caps.numeric_targets
    objects: Counter[str] = Counter()
    images: Counter[str] = Counter()
    per_image: list[int] = []
    areas: list[float] = []
    without = 0
    unlisted = 0
    waiting = 0
    for image_id in active:
        if image_id in drawing:  # counted apart: neither annotated nor not annotated (#3671)
            continue
        found = [] if regression else list(labels.get(image_id) or [])
        if has_pending(found):  # a suggestion is not ground truth: the image waits for review (#1806)
            waiting += 1
            continue
        if caps.single_class:
            found = found[:1]
        without += not found
        unlisted += image_id not in labels  # an image listed with no objects is reviewed: annotated (#2720)
        per_image.append(len(found))
        objects.update(lb.label for lb in found)
        images.update({lb.label for lb in found})
        areas += [
            max(0.0, lb.bbox[2]) * max(0.0, lb.bbox[3]) for lb in found if lb.bbox and len(lb.bbox) >= 4
        ]
    names = [] if regression else list(classes) + [c for c in objects if c not in classes]
    rows = [{"name": c, "objects": objects.get(c, 0), "images": images.get(c, 0)} for c in names]
    rows.sort(key=_by_objects)
    return {
        "task": task.value,
        "single_class": caps.single_class,
        "images": len(active),
        "annotated": len(active) - unlisted - waiting - len(drawing) if not regression else 0,
        "preannotated": waiting,
        "in_progress": len(drawing),
        "without_annotations": without if not regression else 0,
        "classes": rows,
        "objects_per_image": _count_histogram(per_image) if caps.objects else None,
        "box_area": _area_histogram(areas) if caps.objects else None,
        "boxes": len(areas),
    }
