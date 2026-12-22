"""The images the label check puts under suspicion, as a list to review (#1742).

A row of the check is suspicious when its mistakenness reaches :data:`SUSPICIOUS_MISTAKENNESS`, when it is
flagged by confident learning (``issue``), or when an object looks missing or without a counterpart. The list
shows each one with its labels now, the class the check suggests and its score, the highest score first. A row
leaves the list when its labels already hold the suggestion (it was accepted) or when its labels were kept
(``kept`` in ``mistakenness.json``, emptied by the next check).
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from activelabel.curation.label_check import job as label_check_job
from activelabel.images.manifest import Manifest
from activelabel.labels.model import load_annotations_readonly

#: A mistakenness (0..1) from which the label of an image looks wrong.
SUSPICIOUS_MISTAKENNESS = 0.5
#: Rows per page of the list.
PAGE_SIZE = 50
#: The most rows one page may ask for.
MAX_PAGE = 200


def is_suspect(row: Any) -> bool:
    """Whether a row of the label check puts its image under suspicion.

    Args:
        row: The row of one image in ``mistakenness.json`` (older checks have only ``mistakenness``,
            ``missing`` and ``spurious``).

    Returns:
        True for a mistakenness of at least the threshold, an issue, or a missing or spurious object.
    """
    if not isinstance(row, dict):
        return False
    return bool(
        (row.get("mistakenness") or 0) >= SUSPICIOUS_MISTAKENNESS
        or row.get("issue")
        or (row.get("missing") or 0) > 0
        or (row.get("spurious") or 0) > 0
    )


def open_rows(
    scores: Mapping[str, Any], labels: Mapping[str, list[str]], kept: Iterable[str]
) -> list[dict[str, Any]]:
    """The suspicious rows still to review, the highest score first.

    Args:
        scores: Image id to its row of the check.
        labels: Image id to its classes now (an image left out is no longer in the project).
        kept: The images whose labels were kept.

    Returns:
        ``{id, labels, suggested, confidence, score, missing, spurious}`` per row, sorted by score (then id);
        ``confidence`` is the probability of the suggestion (``None`` without one or in an older check).
    """
    done = set(kept)
    rows: list[dict[str, Any]] = []
    for image_id, row in scores.items():
        if image_id in done or image_id not in labels or not is_suspect(row):
            continue
        suggested = row.get("suggested")
        if suggested and suggested in labels[image_id]:
            continue  # the suggestion was accepted
        rows.append(
            {
                "id": image_id,
                "labels": list(labels[image_id]),
                "suggested": suggested or None,
                "confidence": row.get("confidence") if suggested else None,
                "score": float(row.get("mistakenness") or 0),
                "missing": int(row.get("missing") or 0),
                "spurious": int(row.get("spurious") or 0),
            }
        )
    rows.sort(key=lambda r: (-float(r["score"]), str(r["id"])))
    return rows


def pending(project_dir: Path, manifest: Manifest) -> list[dict[str, Any]] | None:
    """The suspicious rows of the last check still to review, among the active images.

    Args:
        project_dir: Folder of the project.
        manifest: Images of the project.

    Returns:
        The rows (:func:`open_rows`), or None when no check was ever run.
    """
    data = label_check_job.saved(project_dir)
    scores = data["scores"]
    if not scores:
        return None
    annotations = load_annotations_readonly(project_dir)
    given = annotations.images if annotations is not None else {}
    labels = {r.id: [lb.label for lb in given.get(r.id, [])] for r in manifest.active()}
    return open_rows(scores, labels, data["kept"])


def page_of(
    rows: list[dict[str, Any]], names: Mapping[str, str], label: str | None, offset: int, limit: int
) -> dict[str, Any]:
    """One page of the rows, of one class or all.

    Args:
        rows: The rows (:func:`open_rows`).
        names: Image id to its file name.
        label: Keep the images that have this class now; None keeps all.
        offset: The first row of the page.
        limit: How many rows (at most :data:`MAX_PAGE`).

    Returns:
        ``{items, total, all, classes}``: the rows of the page with their ``name``, how many match, how many
        there are in all, and how many rows each class has (for the class filter).
    """
    classes: dict[str, int] = {}
    for row in rows:
        for name in set(row["labels"]):
            classes[name] = classes.get(name, 0) + 1
    chosen = rows if label is None else [r for r in rows if label in r["labels"]]
    start = max(0, offset)
    items = [{**r, "name": names.get(r["id"], r["id"])} for r in chosen[start : start + min(limit, MAX_PAGE)]]
    return {"items": items, "total": len(chosen), "all": len(rows), "classes": classes}
