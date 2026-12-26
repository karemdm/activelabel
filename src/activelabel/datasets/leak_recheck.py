"""Leaks of a saved version checked again once the curation or the map can compare more (#2818).

A version freezes the leak report of the moment it was made (:func:`activelabel.datasets.leaks.find_leaks`).
Made before the curation ran, it compared only identical copies, and near duplicates found later in different
parts went unseen: the test scores of the models trained on it look better than they are. When the perceptual
hashes or the similarity map now cover more of its images than they did, the report is made again on the
version's own parts, with the current images and thresholds. The answer is kept while the version, the images,
the curation and the map do not change.
"""

from __future__ import annotations

import copy
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.storage import cached_build, read_json
from activelabel.datasets.leaks import find_leaks
from activelabel.datasets.options import PARTS
from activelabel.images.curation_record import curation_path
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore

WAYS = ("phash", "map")  # the ways of comparing that depend on what the curation and the map measured


def _part_of(data: dict[str, Any]) -> tuple[dict[str, str], list[str]]:
    """The part of each image of a version, and the parts in display order (as the split made them).

    Args:
        data: the stored version (``parts`` and ``folds``).

    Returns:
        ``(image id -> part, parts)``; a fold is ``fold<N>`` (0-based) and the folds come after the test part.
    """
    folds = data.get("folds")
    part_of = {i: p for p, ids in (data.get("parts") or {}).items() for i in ids}
    part_of.update({i: f"fold{n}" for n, f in enumerate(folds or []) for i in f})
    order = list(PARTS) if folds is None else ["test", *[f"fold{n}" for n in range(len(folds))]]
    return part_of, order


def _measured(report: dict[str, Any], total: int) -> dict[str, int]:
    """How many images of a report each way of comparing covered.

    Args:
        report: a leak report.
        total: the images the report was made on.

    Returns:
        ``{phash: n, map: n}``; 0 for a way that did not run.
    """
    missing = report.get("unchecked") or {}
    checked = report.get("checked") or []
    return {w: (total - int(missing.get(w, total))) if w in checked else 0 for w in WAYS}


def _recheck(project_dir: Path, path: Path) -> dict[str, Any] | None:
    """The leak report of a version, made again when the hashes or the map now cover more of its images.

    Args:
        project_dir: folder of the project.
        path: the version file.

    Returns:
        The frozen report when nothing more can be compared (None for a version made before the check, #609);
        otherwise the new report with the frozen ``groups`` and ``rechecked: true``.
    """
    data = read_json(path)
    frozen = data.get("leaks") if data else None
    if not isinstance(frozen, dict) or not any((frozen.get("unchecked") or {}).get(w) for w in WAYS):
        return frozen
    part_of, order = _part_of(data)
    records = Manifest(project_dir).load()
    where = {i: p for i, p in part_of.items() if i in records}  # images removed since then are left out
    if not where:
        return frozen
    before = _measured(frozen, len(part_of))
    report = find_leaks(project_dir, records, where, order)
    after = _measured(report, len(where))
    if not any(after[w] > before[w] for w in WAYS):
        return frozen
    return {**report, "groups": frozen.get("groups"), "rechecked": True}


def current_leaks(project_dir: Path, path: Path) -> dict[str, Any] | None:
    """The leak report a version shows now: the frozen one, or one made again (see :func:`_recheck`).

    Args:
        project_dir: folder of the project.
        path: the version file.

    Returns:
        The report (shared: copy it before changing it), or None for a version made before the check.
    """
    paths = (
        path,
        Manifest(project_dir).path,
        curation_path(project_dir),
        SimilarityStore(project_dir).vectors_path,
    )
    return cached_build(paths, partial(_recheck, project_dir, path), "version_leaks")


def with_current_leaks(summary: dict[str, Any], project_dir: Path, path: Path) -> dict[str, Any]:
    """A version summary with the leak report it shows now and the warning that goes with it.

    Args:
        summary: the summary of the version (changed in place).
        project_dir: folder of the project.
        path: the version file.

    Returns:
        The summary; a report made again replaces ``leaks`` and the ``split_leaks`` warning.
    """
    report = current_leaks(project_dir, path)
    if not (isinstance(report, dict) and report.get("rechecked")):
        return summary
    summary["leaks"] = copy.deepcopy(report)
    warnings = [w for w in summary.get("warnings") or [] if w.get("code") != "split_leaks"]
    if report["pairs"]:
        warnings.append({"code": "split_leaks", "pairs": report["pairs"], "images": report["images"]})
    summary["warnings"] = warnings
    return summary
