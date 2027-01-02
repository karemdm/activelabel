"""Safety copies of a project's ``annotations.json``: make them, list them and restore one.

A copy is made before anything that replaces labels in bulk (a class removed, a task change that discards the
labels, a FiftyOne or CVAT apply, a class renamed in CVAT, an import that replaces, a restore). It is saved
next to the original as ``annotations.<UTC time>Z[.<reason>].bak.json``; the reason is one of :data:`REASONS`.
Copies made before this naming existed have no ``Z``; their time is the file's modification time. Labels a
copy holds for images deleted since are not counted and not restored (no label without its image). Only the
newest :data:`KEEP_BACKUPS` copies of a project are kept, and only as many as fit in :data:`MAX_BACKUP_BYTES`
(the newest one always).
"""

from __future__ import annotations

import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import DamagedFile, read_json
from activelabel.images.manifest import Manifest
from activelabel.labels.model import (
    AnnotationSet,
    annotations_lock,
    annotations_path,
    reviewed_images,
    save_annotations,
)
from activelabel.workspace.projects import ProjectStore

REASONS = (
    "bulk",
    "classes",
    "task",
    "apply",
    "sync",
    "rename",
    "replace",
    "add",
    "update",
    "restore",
    "review",
    "reject",
    "neighbours",
    "version",
    "interpolate",
    "follow",
)
KEEP_BACKUPS = 20  # copies kept per project; older ones are deleted when a new one is made
MAX_BACKUP_BYTES = 512 * 1024**2  # and at most this much disk for them (the newest copy is always kept)
STAMP = "%Y%m%dT%H%M%S"
NAME = re.compile(
    r"annotations\.(?P<stamp>\d{8}T\d{6})(?P<utc>Z?)(?:-(?P<n>\d+))?(?:\.(?P<reason>[a-z]+))?\.bak\.json"
)


def make_backup(project_dir: Path, reason: str = "", keep_names: frozenset[str] = frozenset()) -> str:
    """Copy ``annotations.json`` to a new safety copy and delete the oldest ones (see :func:`prune_backups`).

    Call it while holding :func:`activelabel.labels.model.annotations_lock`, before the file is changed.

    Args:
        project_dir: the project folder.
        reason: why the copy is made (one of :data:`REASONS`), kept in the name; empty when unknown.
        keep_names: copies the prune of this call must not delete (the one a restore is reading).

    Returns:
        The file name of the copy, or an empty string when the project has no ``annotations.json``.

    Raises:
        CodedError: ``reason`` is not one of :data:`REASONS` (``backup_reason_unknown``).
    """
    if reason and reason not in REASONS:
        raise CodedError("backup_reason_unknown", f"Unknown backup reason: {reason}", reason=reason)
    source = annotations_path(project_dir)
    if not source.exists():
        return ""
    stamp = datetime.now(UTC).strftime(STAMP) + "Z"
    suffix = f".{reason}" if reason else ""
    # two copies in the same second must not overwrite each other, and the later one sorts as newer
    same = (NAME.fullmatch(p.name) for p in project_dir.glob(f"annotations.{stamp}*.bak.json"))
    n = 1 + max((int(m["n"] or 1) for m in same if m is not None), default=0)
    name = f"annotations.{stamp}{suffix}.bak.json" if n == 1 else f"annotations.{stamp}-{n}{suffix}.bak.json"
    shutil.copyfile(source, project_dir / name)
    prune_backups(project_dir, keep_names=keep_names)
    return name


def prune_backups(
    project_dir: Path,
    keep: int = KEEP_BACKUPS,
    max_bytes: int = MAX_BACKUP_BYTES,
    keep_names: frozenset[str] = frozenset(),
) -> list[str]:
    """Delete the oldest safety copies of a project so that at most ``keep`` remain, in at most ``max_bytes``.

    The copies of a big project are tens of MB each (#902): the newest copies are kept while they fit in
    ``max_bytes`` together; the newest one is always kept, whatever its size.

    Args:
        project_dir: the project folder.
        keep: how many of the newest copies to keep.
        max_bytes: how much disk the copies kept may take together.
        keep_names: copies never deleted, even when old or over the limits (they still count in them).

    Returns:
        The names of the copies deleted, oldest last.
    """
    removed = []
    total = 0
    for k, (path, _match, _created_at) in enumerate(_copies(project_dir)):
        try:
            total += path.stat().st_size
        except OSError:
            continue
        if (k >= keep or (k > 0 and total > max_bytes)) and path.name not in keep_names:
            path.unlink(missing_ok=True)
            removed.append(path.name)
    return removed


def _copies(project_dir: Path) -> list[tuple[Path, re.Match[str], str]]:
    """The safety copy files of a project, newest first (without reading them).

    Args:
        project_dir: the project folder.

    Returns:
        ``(path, match of its name, creation time in UTC)`` per copy.
    """
    found = []
    for path in project_dir.glob("annotations.*.bak.json"):
        match = NAME.fullmatch(path.name)
        if match is not None:
            found.append((path, match, _created(path, match["stamp"], bool(match["utc"]))))
    return sorted(found, key=lambda item: (item[2], int(item[1]["n"] or 1)), reverse=True)


def _created(path: Path, stamp: str, utc: bool) -> str:
    """Time a copy was made, ISO 8601 in UTC.

    Args:
        path: the copy.
        stamp: the time written in its name.
        utc: whether the name says that the time is UTC.

    Returns:
        The time from the name; the file's modification time for a copy made before names carried UTC.
    """
    if utc:
        moment = datetime.strptime(stamp, STAMP).replace(tzinfo=UTC)
    else:
        moment = datetime.fromtimestamp(path.stat().st_mtime, UTC)
    return moment.isoformat(timespec="seconds")


def _read_copy(path: Path, images: set[str]) -> AnnotationSet | None:
    """The annotations of a copy, without the images deleted since, or None when it cannot be read.

    Args:
        path: the copy.
        images: the ids of the project's images now.

    Returns:
        The annotations of the images still in the project, or None.
    """
    try:
        data = read_json(path)
        found = AnnotationSet.from_dict(data) if data else None
    except (DamagedFile, KeyError, ValueError, TypeError, AttributeError):
        return None
    if found is not None:
        found.images = {i: labels for i, labels in found.images.items() if i in images}
    return found


def _counts(found: AnnotationSet) -> tuple[int, int]:
    """Annotated images and their labels in a copy, counted like the project's own counts.

    An image with a pre-annotation still to review is not annotated (:func:`reviewed_images`), so the counts
    of a copy compare with the "annotated" count of the project.

    Args:
        found: the copy as read by :func:`_read_copy`.

    Returns:
        ``(images, labels)``.
    """
    reviewed = reviewed_images(found.images)
    return sum(1 for v in reviewed.values() if v), sum(len(v) for v in reviewed.values())


def list_backups(project_dir: Path) -> list[dict[str, Any]]:
    """The safety copies of a project, newest first.

    Args:
        project_dir: the project folder.

    Returns:
        One dict per copy: ``name``, ``created`` (UTC), ``images`` and ``labels`` of the annotated images
        still in the project (None when the copy cannot be read), ``reason`` (empty when unknown) and
        ``valid`` (it can be restored).
    """
    found = []
    images = set(Manifest(project_dir).ids())
    for path, match, created in _copies(project_dir):
        copy = _read_copy(path, images)
        counts = _counts(copy) if copy is not None else None
        found.append(
            {
                "name": path.name,
                "created": created,
                "images": counts[0] if counts else None,
                "labels": counts[1] if counts else None,
                "reason": match["reason"] or "",
                "valid": counts is not None,
            }
        )
    return found


def backup_path(project_dir: Path, name: str) -> Path:
    """The file of a safety copy, after checking that ``name`` is really the name of one.

    Args:
        project_dir: the project folder.
        name: the name sent by the caller; only the names :func:`make_backup` writes are accepted, so
            nothing outside the project folder can be reached.

    Returns:
        The path of the copy.

    Raises:
        CodedError: the name is not that of a safety copy (``backup_name_invalid``).
        FileNotFoundError: no such copy.
    """
    if NAME.fullmatch(name) is None:
        raise CodedError("backup_name_invalid", "That is not the name of a safety copy.")
    path = project_dir / name
    if not path.is_file():
        raise FileNotFoundError("That safety copy no longer exists.")
    return path


def restore_backup(store: ProjectStore, project_id: int, name: str) -> dict[str, Any]:
    """Make a safety copy the ground truth again (after a copy of the current file).

    The project takes the task of the copy, and gets the classes of the copy it does not have yet (so no
    label is left with a class the project does not know). Labels of images deleted since stay out.

    Args:
        store: the projects.
        project_id: the project.
        name: file name of the copy (see :func:`list_backups`).

    Returns:
        ``restored`` (the name), ``backup`` (the copy of the file that was replaced, empty when there was
        none), ``images`` and ``labels`` of the restored ground truth (annotated images still in the project).

    Raises:
        CodedError: invalid name, or a copy that cannot be read (``backup_unreadable``).
        FileNotFoundError: no such copy.
    """
    project_dir = store.dir(project_id)
    path = backup_path(project_dir, name)
    with annotations_lock(project_dir):
        restored = _read_copy(path, set(Manifest(project_dir).ids()))
        if restored is None:
            raise CodedError(
                "backup_unreadable", "That safety copy cannot be read, so it cannot be restored."
            )
        counts = _counts(restored)
        project = store.get(project_id)
        known = {c.lower() for c in project.classes}
        classes = [*project.classes]
        for label in [*restored.classes, *(lb.label for v in restored.images.values() for lb in v)]:
            if label.lower() not in known:
                known.add(label.lower())
                classes.append(label)
        saved = make_backup(project_dir, "restore", keep_names=frozenset({name}))
        if restored.task != project.task or classes != project.classes:
            project = store.update(project_id, task=restored.task, classes=classes)
        restored.classes = list(project.classes)
        save_annotations(project_dir, restored)
    return {"restored": name, "backup": saved, "images": counts[0], "labels": counts[1]}
