"""Disk a project takes, by what it holds, and the cleanup of its training runs (#892).

:func:`usage` adds the bytes of every file of a project to one category (:data:`CATEGORIES`).
:func:`remove_checkpoints` and :func:`delete_old_runs` free the space of the runs that were not saved as a
model: a run is *saved* when a model card names it (``run``), and a run that is queued or running is never
touched. A saved model keeps its own weights, so the cleanup never reaches them.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.jobs.jobs import CANCELLED, DONE, FAILED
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
CHECKPOINT = "last.pt"
#: Statuses of a run that has ended (a queued or running run is left alone).
FINISHED = (DONE, FAILED, CANCELLED)
IMAGE_FOLDERS = ("images", "videos", "thumbs")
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


def checkpoints(project_dir: Path) -> dict[str, int]:
    """The checkpoints (``last.pt``) of the ended runs that were not saved.

    Args:
        project_dir: the project folder.

    Returns:
        ``{runs, bytes}``: how many runs hold one and how much disk they take.
    """
    store = RunStore(project_dir)
    runs = bytes_ = 0
    for run in _removable(project_dir, store):
        files = list(store.path(run["number"]).rglob(CHECKPOINT))
        runs += bool(files)
        bytes_ += sum(f.stat().st_size for f in files if f.is_file())
    return {"runs": runs, "bytes": bytes_}


def remove_checkpoints(project_dir: Path) -> dict[str, int]:
    """Delete the checkpoint of every ended run that was not saved (its ``best.pt`` stays).

    Args:
        project_dir: the project folder.

    Returns:
        ``{runs, bytes}``: how many runs lost it and how much disk that freed.
    """
    store = RunStore(project_dir)
    runs = freed = 0
    with store.lock:
        for run in _removable(project_dir, store):
            removed = 0
            for file in store.path(run["number"]).rglob(CHECKPOINT):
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
