"""Numbers for the curation screen: counts, image lists per issue, histograms, suggestions."""

from __future__ import annotations

from typing import Any

import numpy as np

from activelabel.curation.checks.distributions import distributions
from activelabel.curation.checks.issues import BLURRY, BRIGHT, DARK, ISSUES, LOW_CONTRAST, NEAR_DUPLICATE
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


def summary(manifest: Manifest) -> dict[str, Any]:
    """Overview of the quality of a project (excluded images are not counted in issues or charts).

    Args:
        manifest: images of the project.

    Returns:
        ``{"totals": {images, active, excluded, measured}, "issues": {name: count},
        "issue_ids": {name: [image ids]}, "histograms": {metric: {"edges", "counts"}}}``.
    """
    records = manifest.all()
    active = [r for r in records if r.status == "active"]
    issue_ids: dict[str, list[str]] = {issue: [] for issue in ISSUES}
    for record in active:
        for issue in record.issues:
            issue_ids.setdefault(issue, []).append(record.id)
    return {
        "totals": {
            "images": len(records),
            "active": len(active),
            "excluded": len(records) - len(active),
            "measured": sum(1 for r in active if r.metrics),
        },
        "issues": {issue: len(ids) for issue, ids in issue_ids.items()},
        "issue_ids": issue_ids,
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
        "without_annotations", "coverage" (annotated / active, 0 without images), "boxes",
        "classes": [{"name", "images", "objects"}] (most objects first)}``.
    """
    quality = summary(manifest)
    counts = distributions(annotations, manifest, classes, task)
    active = quality["totals"]["active"]
    return {
        "totals": quality["totals"],
        "issues": quality["issues"],
        "annotated": counts["annotated"],
        "without_annotations": counts["without_annotations"],
        "coverage": counts["annotated"] / active if active else 0.0,
        "boxes": counts["boxes"],
        "classes": counts["classes"],
    }


def _worth_excluding(record: ImageRecord) -> bool:
    """Whether an image has issues that make it a good candidate for exclusion.

    Args:
        record: the image.

    Returns:
        True for a near duplicate, or a blurry image that is also dark, bright or low contrast.
    """
    issues = set(record.issues)
    return NEAR_DUPLICATE in issues or (BLURRY in issues and bool(issues & {DARK, BRIGHT, LOW_CONTRAST}))


def suggest_exclusions(manifest: Manifest) -> list[str]:
    """Ids of active images the user will most likely want to remove (never excludes anything).

    Conservative: near duplicates, and blurry images that are also dark, overexposed or flat.

    Args:
        manifest: images of the project.

    Returns:
        The ids of the active images worth excluding.
    """
    return [r.id for r in manifest.active() if _worth_excluding(r)]
