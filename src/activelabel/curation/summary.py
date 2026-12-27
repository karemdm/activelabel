"""Numbers for the curation screen: counts, image lists per issue, histograms, suggestions."""

from __future__ import annotations

from collections.abc import Collection
from typing import Any

import numpy as np

from activelabel.curation.checks.distributions import distributions
from activelabel.images.curation_record import (
    BLURRY,
    BRIGHT,
    DARK,
    EXACT_DUPLICATE,
    ISSUES,
    LOW_CONTRAST,
    NEAR_DUPLICATE,
    exact_copies,
    has_problem,
    load_duplicate_of,
    load_reviewed,
    open_issues,
)
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import AnnotationSet
from activelabel.labels.tasks import Task

BINS = 20
HISTOGRAM_METRICS = ("brightness", "contrast", "sharpness")


def _histogram(values: list[float]) -> dict[str, list[float]]:
    """``BINS`` equal bins between the minimum and maximum (a single bin of data if all equal).

    Args:
        values: the measured values.

    Returns:
        ``{"edges": [...], "counts": [...]}`` (both empty without values; when all values are equal the
        range is that value to that value plus 1).
    """
    if not values:
        return {"edges": [], "counts": []}
    low, high = min(values), max(values)
    if high == low:
        high = low + 1.0
    counts, edges = np.histogram(values, bins=BINS, range=(low, high))
    return {"edges": [round(float(e), 3) for e in edges], "counts": [int(c) for c in counts]}


def summary(manifest: Manifest, members: Collection[str] | None = None) -> dict[str, Any]:
    """Overview of the quality of a project (excluded images are not counted in issues or charts).

    Args:
        manifest: images of the project.
        members: only these images (a task's, #2422); every image when None.

    Returns:
        ``{"totals": {images, active, excluded, measured}, "issues": {name: count}, "flagged": count,
        "kept": count, "histograms": {metric: {"edges", "counts"}}}``: ``flagged`` counts the images with a
        problem (an informative check alone is not one, see :func:`has_problem`) that nobody decided to keep;
        ``kept`` counts the ones kept (see :func:`~activelabel.images.curation_record.open_issues`), and
        ``issues`` leaves their problems out; the ids of an issue are read from the image list (``issue`` with
        ``ids_only``), not sent here (#1743).
    """
    records = [r for r in manifest.all_readonly() if members is None or r.id in members]  # only read (#1959)
    active = [r for r in records if r.status == "active"]
    reviewed = load_reviewed(manifest.project_dir)
    counts: dict[str, int] = dict.fromkeys(ISSUES, 0)
    flagged = 0
    for record in active:
        left = open_issues(record, reviewed)  # a problem kept by a person is no longer counted (#2939)
        flagged += has_problem(left)
        for issue in left:
            counts[issue] = counts.get(issue, 0) + 1
    return {
        "totals": {
            "images": len(records),
            "active": len(active),
            "excluded": len(records) - len(active),
            "measured": sum(1 for r in active if r.metrics),
        },
        "issues": counts,
        "flagged": flagged,
        "kept": sum(1 for r in active if r.id in reviewed and len(open_issues(r, reviewed)) < len(r.issues)),
        "histograms": {
            metric: _histogram([r.metrics[metric] for r in active if metric in r.metrics])
            for metric in HISTOGRAM_METRICS
        },
    }


def project_summary(
    annotations: AnnotationSet | None, manifest: Manifest, classes: list[str], task: Task
) -> dict[str, Any]:
    """The totals of a project's health cards in one answer (#902): images, issues, classes, coverage.

    Excluded images are left out of everything but ``totals``.

    Args:
        annotations: the ground truth of the project, or None when there is none yet.
        manifest: images of the project.
        classes: classes of the project (listed even with no image).
        task: task of the project.

    Returns:
        ``{"totals": {images, active, excluded, measured}, "issues": {name: images}, "annotated",
        "preannotated" (images with a pre-annotation to review, left out of the rest), "without_annotations",
        "coverage" (annotated / active, 0 without images), "boxes",
        "classes": [{"name", "images", "objects"}] (most objects first)}``.
    """
    quality = summary(manifest)
    counts = distributions(annotations, manifest, classes, task)
    active = quality["totals"]["active"]
    return {
        "totals": quality["totals"],
        "issues": quality["issues"],
        "annotated": counts["annotated"],
        "preannotated": counts["preannotated"],
        "without_annotations": counts["without_annotations"],
        "coverage": counts["annotated"] / active if active else 0.0,
        "boxes": counts["boxes"],
        "classes": counts["classes"],
    }


#: The kinds of suggestion, in the order an image is put in the first that fits (#1735).
SUGGESTION_KINDS = (EXACT_DUPLICATE, NEAR_DUPLICATE, BLURRY)


def _suggestion_kind(record: ImageRecord, exact: set[str], reviewed: dict[str, list[str]]) -> str | None:
    """The kind of suggestion of an image: an exact copy, a near duplicate, or blurry and badly exposed.

    Args:
        record: the image.
        exact: the ids of the exact copies (:func:`~activelabel.images.curation_record.exact_copies`).
        reviewed: the images a person kept (their problems are not suggested for exclusion, #2939).

    Returns:
        One of :data:`SUGGESTION_KINDS`, or None when the image is not worth excluding.
    """
    issues = set(open_issues(record, reviewed))
    if NEAR_DUPLICATE in issues:
        return EXACT_DUPLICATE if record.id in exact else NEAR_DUPLICATE
    if BLURRY in issues and issues & {DARK, BRIGHT, LOW_CONTRAST}:
        return BLURRY
    return None


def suggest_exclusions(manifest: Manifest, members: Collection[str] | None = None) -> dict[str, list[str]]:
    """Ids of active images the user will most likely want to remove, by kind (never excludes anything).

    Conservative: exact copies and near duplicates of the image kept in their group, and blurry images
    that are also dark, overexposed or flat. Each image is in one kind only.

    Args:
        manifest: images of the project.
        members: only these images (a task's, #2422); every image when None.

    Returns:
        ``{kind: [ids]}`` for every kind of :data:`SUGGESTION_KINDS` (possibly empty).
    """
    active = [r for r in manifest.active() if members is None or r.id in members]
    exact = exact_copies(load_duplicate_of(manifest.project_dir), active)
    reviewed = load_reviewed(manifest.project_dir)
    kinds: dict[str, list[str]] = {kind: [] for kind in SUGGESTION_KINDS}
    for record in active:
        kind = _suggestion_kind(record, exact, reviewed)
        if kind:
            kinds[kind].append(record.id)
    return kinds
