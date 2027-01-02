"""Leaks of a saved version checked again once the curation or the map can compare more (#2818).

A version freezes the leak report of the moment it was made (:func:`activelabel.datasets.leaks.find_leaks`).
Made before the curation ran, it compared only identical copies, and near duplicates found later in different
parts went unseen: the test scores of the models trained on it look better than they are. When the perceptual
hashes or the similarity map now cover more of its images than they did, the report is made again on the
version's own parts, with the current images and thresholds.

That check compares every image of the version and takes about a minute on 20 thousand images, so it never
runs inside a request (#3124): a version shows at once the last report saved for it
(``datasets/leaks/v<N>.json``, or the frozen one before the first check), and when the version, the images,
the curation or the map changed since that report was saved, one worker checks again in the background,
one version at a time. Nothing changed: nothing is checked again.
"""

from __future__ import annotations

import copy
import logging
import threading
from pathlib import Path
from typing import Any, TypeGuard

from activelabel.core.storage import cached_read, file_stamp, read_json, write_json
from activelabel.datasets.leaks import find_leaks
from activelabel.datasets.options import PARTS
from activelabel.datasets.version_digest import read_digest
from activelabel.images.curation_record import curation_path
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore

log = logging.getLogger(__name__)

WAYS = ("phash", "map")  # the ways of comparing that depend on what the curation and the map measured
#: Folder of ``datasets/`` with the last report checked again of each version, and what it was made from.
SAVED_DIR = "leaks"


def part_of(data: dict[str, Any]) -> tuple[dict[str, str], list[str]]:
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


def _unchecked(report: dict[str, Any], total: int) -> dict[str, int]:
    """How many images of a report each way of comparing left out.

    Args:
        report: a leak report.
        total: the images the report was made on.

    Returns:
        ``{phash: n, map: n}``; ``total`` for a way that did not run.
    """
    missing = report.get("unchecked") or {}
    checked = report.get("checked") or []
    return {w: min(int(missing.get(w, total)), total) if w in checked else total for w in WAYS}


def _covers_more(frozen: dict[str, Any], report: dict[str, Any], total: int, left: int) -> bool:
    """Whether a new report compares some image still in the version that the frozen one left out.

    The frozen report counts the images of the version when it was saved, the new one those still there
    (#4314): the images left out then and still there are at most the fewer of the frozen count and the
    images left, so the new report covers more when it leaves out fewer than that.

    Args:
        frozen: the report the version was saved with.
        report: the report made again on the images left.
        total: the images of the version.
        left: the images of the version still in the project.

    Returns:
        True when some way of comparing left out fewer images.
    """
    before, after = _unchecked(frozen, total), _unchecked(report, left)
    return any(after[w] < min(before[w], left) for w in WAYS)


def can_recheck(frozen: Any) -> TypeGuard[dict[str, Any]]:
    """Whether a frozen report left images out that a later curation or map may compare.

    Args:
        frozen: the report the version was saved with (None before the check existed, #609).

    Returns:
        True when some way of comparing did not cover every image of the version.
    """
    return isinstance(frozen, dict) and any((frozen.get("unchecked") or {}).get(w) for w in WAYS)


def _recheck(project_dir: Path, path: Path) -> dict[str, Any] | None:
    """The leak report of a version, made again when the hashes or the map now cover more of its images.

    Args:
        project_dir: folder of the project.
        path: the version file.

    Returns:
        The frozen report when nothing more can be compared (None for a version made before the check, #609);
        otherwise the new report with the frozen ``groups`` and ``rechecked: true``.
    """
    found = read_digest(path)  # the parts, without the copy of the labels
    data = found.data if found else {}
    frozen = data.get("leaks")
    if not can_recheck(frozen):
        return frozen
    parts, order = part_of(data)
    records = Manifest(project_dir).load()
    where = {i: p for i, p in parts.items() if i in records}  # images removed since then are left out
    if not where:
        return frozen
    report = find_leaks(project_dir, records, where, order)
    if not _covers_more(frozen, report, len(parts), len(where)):
        return frozen
    return {**report, "groups": frozen.get("groups"), "rechecked": True}


def saved_path(path: Path) -> Path:
    """File of the last report checked again of a version.

    Args:
        path: the version file (``datasets/v<N>.json``).

    Returns:
        ``datasets/leaks/v<N>.json``.
    """
    return path.parent / SAVED_DIR / path.name


def _stamps(project_dir: Path, path: Path) -> list[list[int] | None]:
    """What the check of a version reads, as it is now: the version, the images, the curation, the map.

    Args:
        project_dir: folder of the project.
        path: the version file.

    Returns:
        ``[mtime_ns, size]`` of each file (None for a file that does not exist), in a fixed order.
    """
    files = (
        path,
        Manifest(project_dir).path,
        curation_path(project_dir),
        SimilarityStore(project_dir).vectors_path,
    )
    return [list(stamp) if stamp else None for stamp in map(file_stamp, files)]


def _read_saved(path: Path) -> dict[str, Any] | None:
    """A saved check, as written by :func:`_check_and_save`.

    Args:
        path: the file of the saved check.

    Returns:
        ``{stamps, report}``, or None when the file is missing or not a saved check.
    """
    data = read_json(path)
    return data if isinstance(data, dict) and "stamps" in data and "report" in data else None


def _check_and_save(project_dir: Path, path: Path) -> None:
    """Check a version again and save the report with what it was made from (the body of the worker).

    A version deleted, or a project moved to the trash, meanwhile is not written to, nor left with a saved
    check (#4534).

    Args:
        project_dir: folder of the project.
        path: the version file.
    """
    stamps = _stamps(project_dir, path)  # before the check: a change meanwhile makes it run again next time
    report = _recheck(project_dir, path)
    if path.is_file():
        write_json(saved_path(path), {"stamps": stamps, "report": report})
        if not path.is_file():  # deleted between the check and the write: no orphan left (#4534)
            saved_path(path).unlink(missing_ok=True)


class _Worker:
    """Checks the versions asked for in the background, one at a time, each once while it waits."""

    def __init__(self) -> None:
        """An idle worker (its thread starts with the first version asked for)."""
        self._lock = threading.Lock()
        self._waiting: dict[Path, Path] = {}  # version file -> project folder, in the order asked
        self._busy: Path | None = None
        self._idle = threading.Event()
        self._idle.set()

    def ask(self, project_dir: Path, path: Path) -> None:
        """Queue a version, unless it is already waiting or being checked.

        Args:
            project_dir: folder of the project.
            path: the version file.
        """
        with self._lock:
            if path in self._waiting or path == self._busy:
                return
            self._waiting[path] = project_dir
            if self._idle.is_set():
                self._idle.clear()
                threading.Thread(target=self._run, name="activelabel-leak-check", daemon=True).start()

    def _run(self) -> None:
        """Check the waiting versions until none is left."""
        while True:
            with self._lock:
                if not self._waiting:
                    self._busy = None
                    self._idle.set()
                    return
                path = next(iter(self._waiting))
                project_dir = self._waiting.pop(path)
                self._busy = path
            try:
                _check_and_save(project_dir, path)
            except Exception:  # noqa: BLE001 - one broken version must not stop the others
                log.exception("Checking the leaks of %s again failed", path)

    def wait(self, timeout: float | None = None) -> bool:
        """Wait until no version waits or is being checked (for tests and shutdown).

        Args:
            timeout: the most seconds to wait (None: no limit).

        Returns:
            True when the worker is idle.
        """
        return self._idle.wait(timeout)


_WORKER = _Worker()


def wait_for_checks(timeout: float | None = None) -> bool:
    """Wait for the background checks asked so far to finish (see :class:`_Worker`).

    Args:
        timeout: the most seconds to wait (None: no limit).

    Returns:
        True when no check is waiting or running.
    """
    return _WORKER.wait(timeout)


def current_leaks(
    project_dir: Path, path: Path, frozen: Any, ask: bool = True
) -> tuple[dict[str, Any] | None, bool]:
    """The leak report a version shows now, at once, and whether a new check of it is on its way.

    Args:
        project_dir: folder of the project.
        path: the version file.
        frozen: the report the version was saved with.
        ask: whether a report out of date queues a check; False only reads (the list of trainings, #4525).

    Returns:
        ``(report, checking)``: the last saved report (the frozen one before the first check; shared: copy
        it before changing it), and True when the version, the images, the curation or the map changed since
        it was saved, which queues a check in the background (see :class:`_Worker`).
    """
    if not can_recheck(frozen):
        return frozen, False
    saved = cached_read(saved_path(path), _read_saved)
    report = saved["report"] if saved else frozen
    if not ask or (saved and saved["stamps"] == _stamps(project_dir, path)):
        return report, False
    _WORKER.ask(project_dir, path)
    return report, True


def forget_saved(path: Path) -> None:
    """Remove the saved check of a deleted version.

    Args:
        path: the version file.
    """
    saved_path(path).unlink(missing_ok=True)


def with_current_leaks(summary: dict[str, Any], project_dir: Path, path: Path) -> dict[str, Any]:
    """A version summary with the leak report it shows now and the warning that goes with it.

    Args:
        summary: the summary of the version, with the frozen ``leaks`` (changed in place).
        project_dir: folder of the project.
        path: the version file.

    Returns:
        The summary with ``leaks_checking`` (True while a check of it runs in the background); a report made
        again replaces ``leaks`` and the ``split_leaks`` warning.
    """
    report, checking = current_leaks(project_dir, path, summary.get("leaks"))
    summary["leaks_checking"] = checking
    if not (isinstance(report, dict) and report.get("rechecked")):
        return summary
    summary["leaks"] = copy.deepcopy(report)
    warnings = [w for w in summary.get("warnings") or [] if w.get("code") != "split_leaks"]
    if report["pairs"]:
        warnings.append({"code": "split_leaks", "pairs": report["pairs"], "images": report["images"]})
    summary["warnings"] = warnings
    return summary
