"""Disk a project takes, by what it holds, and the cleanup of its training runs (#892).

:func:`usage` adds the bytes of every file of a project to one category (:data:`CATEGORIES`).
:func:`remove_checkpoints` and :func:`delete_old_runs` free the space of the runs that were not saved as a
model: a run is *saved* when a model card names it (``run``), and a run that is queued or running is never
touched. The checkpoint of a run that failed or was canceled is its resume point: it stays unless asked for
(#3113). A saved model keeps its own weights, so the cleanup never reaches them.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, CHECKPOINT, FAILED, FINISHED
from activelabel.core.storage import THUMBS_DIR
from activelabel.training.models.store import EXPORT_FILES, ModelStore
from activelabel.training.runs.store import RunBusy, RunNotFound, RunStore
from activelabel.workspace.backups import NAME as BACKUP_NAME
from activelabel.workspace.projects import DELETED_DIR, TRASH_PREFIX

CATEGORIES = (
    "images",
    "datasets",
    "runs",
    "checkpoints",
    "models",
    "exports",
    "backups",
    "analyses",
    "other",
)
IMAGE_FOLDERS = ("images", "videos", THUMBS_DIR)
#: The results of the analyses of the images, at the top of a project folder.
ANALYSIS_FILES = frozenset(
    {"curation.json", "similarity.json", "similarity.npz", "preannotations.json", "preannotations"}
)
SECONDS_PER_DAY = 86400


def walk_sizes(path: Path) -> Iterator[tuple[tuple[str, ...], int]]:
    """The files under a folder with their sizes (links are not followed; unreadable files are skipped).

    One directory listing per folder: the size comes with each entry of :func:`os.scandir` (on Windows
    without asking the system again per file), so a project of 50 000 images is not one ``lstat`` per
    image (#2143).

    Args:
        path: the folder.

    Yields:
        ``(parts, bytes)`` per file: the names from ``path`` down to the file, and its size.
    """
    pending: list[tuple[str, tuple[str, ...]]] = [(str(path), ())]
    while pending:
        folder, base = pending.pop()
        try:
            with os.scandir(folder) as entries:
                listed = list(entries)
        except OSError:
            continue
        for entry in listed:
            try:
                if entry.is_dir(follow_symlinks=False):
                    pending.append((entry.path, (*base, entry.name)))
                    continue
                size = entry.stat(follow_symlinks=False).st_size
            except OSError:
                continue
            yield (*base, entry.name), size


def folder_size(path: Path) -> int:
    """Bytes of the files under a folder (links are not followed; unreadable files are skipped).

    Args:
        path: the folder.

    Returns:
        The total size; 0 when the folder does not exist.
    """
    return sum(size for _parts, size in walk_sizes(path))


def category(parts: tuple[str, ...]) -> str:
    """The category of a file of a project.

    Args:
        parts: the names from the project folder down to the file.

    Returns:
        One of :data:`CATEGORIES`.
    """
    top, name = parts[0], parts[-1]
    if top in IMAGE_FOLDERS:
        return "images"
    if top == "runs":
        return "checkpoints" if name == CHECKPOINT else "runs"
    if top == "models":
        return "exports" if name in EXPORT_FILES.values() else "models"
    if top == "datasets":
        return "datasets"
    if len(parts) == 1 and BACKUP_NAME.fullmatch(name):
        return "backups"
    if top in ANALYSIS_FILES or (len(parts) == 1 and name.endswith(".log")):
        return "analyses"
    return "other"


def usage(project_dir: Path) -> dict[str, int]:
    """The bytes a project takes on disk, by category.

    Args:
        project_dir: the project folder.

    Returns:
        A map with every one of :data:`CATEGORIES` (0 when it holds nothing).
    """
    totals = dict.fromkeys(CATEGORIES, 0)
    for parts, size in walk_sizes(project_dir):
        totals[category(parts)] += size
    return totals


def trash_size(projects_dir: Path) -> int:
    """The bytes of the deleted projects: the trash (``.deleted``) and the leftovers of ``.trash-*``.

    Args:
        projects_dir: the folder that holds the projects.

    Returns:
        The total size; 0 when there is none.
    """
    if not projects_dir.exists():
        return 0
    folders = [*projects_dir.glob(f"{TRASH_PREFIX}*"), projects_dir / DELETED_DIR]
    return sum(folder_size(p) for p in folders if p.is_dir())


def saved_runs(project_dir: Path) -> set[int]:
    """The numbers of the runs that a saved model came from.

    Args:
        project_dir: the project folder.

    Returns:
        The run numbers named by the model cards.
    """
    return {
        int(card["run"])
        for card in ModelStore(project_dir).list()
        if isinstance(card.get("run"), int) and not isinstance(card["run"], bool)
    }


def _removable(project_dir: Path, store: RunStore) -> list[dict[str, Any]]:
    """The runs the cleanup may touch: ended and not saved as a model.

    Args:
        project_dir: the project folder.
        store: its runs.

    Returns:
        Their ``run.json``, oldest first.
    """
    saved = saved_runs(project_dir)
    return [r for r in reversed(store.list()) if r.get("status") in FINISHED and r["number"] not in saved]


def _checkpoint_files(store: RunStore, run: dict[str, Any]) -> list[Path]:
    """The checkpoint files (``last.pt``) of a run.

    Args:
        store: the runs of the project.
        run: its ``run.json``.

    Returns:
        The files, however deep the run keeps them.
    """
    return [f for f in store.path(run["number"]).rglob(CHECKPOINT) if f.is_file()]


def _resumable(run: dict[str, Any]) -> bool:
    """Whether the checkpoint of an ended run is its only way to go on: it failed or was canceled.

    Args:
        run: its ``run.json``.

    Returns:
        True for a failed or canceled run; a run that finished (``done``) has nothing to resume.
    """
    return run.get("status") in (FAILED, CANCELLED)


def checkpoints(project_dir: Path) -> dict[str, int]:
    """The checkpoints (``last.pt``) of the ended runs that were not saved, in two parts (#3113).

    The runs that finished, and the resume points of the ones that failed or were canceled.

    Args:
        project_dir: the project folder.

    Returns:
        ``{runs, bytes, resume_runs, resume_bytes}``: how many finished runs hold a checkpoint and the disk
        they take, and the same for the failed or canceled runs, whose checkpoint is where they could resume.
    """
    store = RunStore(project_dir)
    found = {"runs": 0, "bytes": 0, "resume_runs": 0, "resume_bytes": 0}
    for run in _removable(project_dir, store):
        files = _checkpoint_files(store, run)
        prefix = "resume_" if _resumable(run) else ""
        found[f"{prefix}runs"] += bool(files)
        found[f"{prefix}bytes"] += sum(f.stat().st_size for f in files)
    return found


def remove_checkpoints(project_dir: Path, resume_points: bool = False) -> dict[str, int]:
    """Delete the checkpoint of the ended runs that were not saved (their ``best.pt`` stays).

    A run that failed or was canceled keeps its checkpoint, the only way to resume it, unless
    ``resume_points`` says to remove those too (#3113).

    Args:
        project_dir: the project folder.
        resume_points: also remove the checkpoints of the failed and canceled runs (they cannot be resumed).

    Returns:
        ``{runs, bytes}``: how many runs lost it and how much disk that freed.
    """
    store = RunStore(project_dir)
    runs = freed = 0
    with store.lock:
        for run in _removable(project_dir, store):
            if _resumable(run) and not resume_points:
                continue
            removed = 0
            for file in _checkpoint_files(store, run):
                size = file.stat().st_size
                file.unlink()
                removed += size
            runs += bool(removed)
            freed += removed
    return {"runs": runs, "bytes": freed}


def _age_days(run: dict[str, Any], at: datetime) -> float:
    """How long ago a run ended (or was made, when it has no end time).

    Args:
        run: its ``run.json``.
        at: the time to count from.

    Returns:
        The days; 0 when the run has no readable time.
    """
    try:
        then = datetime.fromisoformat(str(run.get("finished") or run.get("created")))
    except ValueError:
        return 0.0
    if then.tzinfo is None:
        then = then.replace(tzinfo=UTC)
    return (at - then).total_seconds() / SECONDS_PER_DAY


def old_runs(project_dir: Path, days: int, at: datetime | None = None) -> list[dict[str, int]]:
    """The ended runs that were not saved and are older than a number of days.

    Args:
        project_dir: the project folder.
        days: the age, in days, from which a run counts.
        at: the time to count from (now when omitted).

    Returns:
        ``{number, bytes}`` per run, oldest first.
    """
    store = RunStore(project_dir)
    at = at or datetime.now(UTC)
    return [
        {"number": r["number"], "bytes": folder_size(store.path(r["number"]))}
        for r in _removable(project_dir, store)
        if _age_days(r, at) > days
    ]


def delete_old_runs(project_dir: Path, days: int, at: datetime | None = None) -> dict[str, Any]:
    """Delete the ended runs that were not saved and are older than a number of days.

    Args:
        project_dir: the project folder.
        days: the age, in days, from which a run is deleted.
        at: the time to count from (now when omitted).

    Returns:
        ``{deleted, bytes}``: the numbers of the runs deleted and the disk freed.
    """
    store = RunStore(project_dir)
    deleted: list[int] = []
    freed = 0
    with store.lock:
        for item in old_runs(project_dir, days, at):
            try:
                store.delete(item["number"])
            except (RunNotFound, RunBusy):
                continue
            deleted.append(item["number"])
            freed += item["bytes"]
    return {"deleted": deleted, "bytes": freed}
