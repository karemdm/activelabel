"""Numbers for the curation screen: counts, image lists per issue, histograms, suggestions."""

from __future__ import annotations

from collections.abc import Collection
from typing import Any

import numpy as np

from activelabel.curation.checks.distributions import distributions
from activelabel.datasets.target_stats import bin_edges, histogram, significant, values_of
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
from activelabel.labels.model import AnnotationSet, reviewed_images
from activelabel.labels.tasks import Task

BINS = 20
HISTOGRAM_METRICS = ("brightness", "contrast", "sharpness")
#: The charts of the size and the shape of the images, for the small and odd-shaped checks (#4124).
SIZE_HISTOGRAMS = ("short_side", "aspect")


def _size_value(record: ImageRecord, name: str) -> float | None:
    """The shortest side or the long side over the short side of an image.

    Args:
        record: the image.
        name: ``short_side`` or ``aspect``.

    Returns:
        The value, or None for an image without a size.
    """
    short, long = sorted((record.width, record.height))
    if short <= 0:
        return None
    return float(short) if name == "short_side" else long / short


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
        "kept": count, "histograms": {metric: {"edges", "counts"}}}`` (the measured metrics, the shortest
        side and the long side over the short side): ``flagged`` counts the images with a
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
            **{
                metric: _histogram([r.metrics[metric] for r in active if metric in r.metrics])
                for metric in HISTOGRAM_METRICS
            },
            **{name: _histogram(_sizes(active, name)) for name in SIZE_HISTOGRAMS},
        },
    }


def _sizes(records: list[ImageRecord], name: str) -> list[float]:
    """The size values of the measured images, for one chart.

    Args:
        records: the images.
        name: ``short_side`` or ``aspect``.

    Returns:
        One value per measured image with a size.
    """
    values = (_size_value(r, name) for r in records if r.metrics)
    return [v for v in values if v is not None]


def target_summary(
    annotations: AnnotationSet | None, manifest: Manifest, targets: list[str]
) -> list[dict[str, Any]]:
    """The values of each target of a regression project: range, mean, a small histogram and the gaps (#2964).

    Only the active images count, and an image with a pre-annotation to review is left out as in the rest of
    the summary (its values are a model's, not ground truth).

    Args:
        annotations: the ground truth of the project, or None when there is none yet.
        manifest: images of the project.
        targets: the targets of the project, in order.

    Returns:
        ``[{"name", "count" (images with a value), "without" (active images with none, not counting those
        waiting for review), "min", "max", "mean", "edges", "hist"}]``, one per target (the figures are None
        and the histogram empty for a target without values).
    """
    active = {r.id for r in manifest.all_readonly() if r.status == "active"}
    images = reviewed_images(annotations.images) if annotations else {}
    waiting = sum(1 for i in active if i in annotations.images and i not in images) if annotations else 0
    values = values_of({i: found for i, found in images.items() if i in active})
    rows = []
    for name in targets:
        found = list(values.get(name, {}).values())
        edges = bin_edges(found) if found else []
        rows.append(
            {
                "name": name,
                "count": len(found),
                "without": len(active) - waiting - len(found),
                "min": significant(min(found)) if found else None,
                "max": significant(max(found)) if found else None,
                "mean": significant(sum(found) / len(found)) if found else None,
                "edges": [significant(e) for e in edges],
                "hist": histogram(found, edges) if found else [],
            }
        )
    return rows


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
        "preannotated" (images with a pre-annotation to review, left out of the rest), "in_progress"
        (images in progress in the annotator, left out of the rest too, #3671), "without_annotations",
        "coverage" (annotated / active, 0 without images), "boxes",
        "classes": [{"name", "images", "objects"}] (most objects first), "targets" (a regression project
        only: see :func:`target_summary`)}``.
    """
    quality = summary(manifest)
    counts = distributions(annotations, manifest, classes, task)
    active = quality["totals"]["active"]
    return {
        "totals": quality["totals"],
        "issues": quality["issues"],
        "annotated": counts["annotated"],
        "preannotated": counts["preannotated"],
        "in_progress": counts["in_progress"],
        "without_annotations": counts["without_annotations"],
        "coverage": counts["annotated"] / active if active else 0.0,
        "boxes": counts["boxes"],
        "classes": counts["classes"],
        **(
            {"targets": target_summary(annotations, manifest, classes)}
            if task.capabilities.numeric_targets
            else {}
        ),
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
