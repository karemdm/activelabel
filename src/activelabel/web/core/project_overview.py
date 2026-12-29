"""A project with its counts and the status of each step, as the stepper and the project list show it."""

from __future__ import annotations

import os
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.annotations.in_progress import in_progress_ids
from activelabel.core.constants import ACTIVE
from activelabel.core.stamped_file import StampedFile
from activelabel.core.storage import PROJECT_FILE
from activelabel.images.curation_record import INFORMATIVE, has_open_problem, load_reviewed
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import load_annotations_readonly
from activelabel.preannotate.run import annotated_ids, empty_ids, image_state
from activelabel.web.core.state import AppState
from activelabel.workspace.origin import read_origin
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskStore

#: The files the overview is made from: when none of them changed, the summary kept is still right.
_SOURCES = (PROJECT_FILE, "images.json", "annotations.json", "tasks.json", "origin.json", "curation.json")

#: File of the projects folder with the overview of each project and the stamps it was made from.
OVERVIEWS_FILE = "overviews.json"

#: The saved overviews of each projects folder (see :func:`_saved_overviews`).
_SAVED: dict[Path, StampedFile] = {}

#: The overviews already made, by project folder, with the signature of the files they came from.
_KEPT: dict[Path, tuple[tuple[tuple[int, int] | None, ...], dict[str, Any]]] = {}


def _signature(project_dir: Path) -> tuple[tuple[int, int] | None, ...]:
    """Size and modification time of each file the overview reads (None for a missing one).

    Args:
        project_dir: The project folder.

    Returns:
        One entry per file of ``_SOURCES``.
    """
    listed: dict[str, tuple[int, int]] = {}
    try:  # one listing of the folder, not one stat per file: the files are replaced whole (write_json)
        with os.scandir(project_dir) as entries:
            for entry in entries:
                if entry.name in _SOURCES and entry.is_file():
                    stat = entry.stat()
                    listed[entry.name] = (stat.st_mtime_ns, stat.st_size)
    except OSError:
        return (None,) * len(_SOURCES)
    return tuple(listed.get(name) for name in _SOURCES)


def project_overview_cached(state: AppState, project: Project) -> dict[str, Any]:
    """:func:`project_overview`, read again only when a file of the project changed.

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        The overview (a copy: the caller may change it).
    """
    project_dir = state.store.dir(project.id)
    signature = _signature(project_dir)
    kept = _KEPT.get(project_dir)
    if kept is None or kept[0] != signature:
        saved = _saved_overviews(state.store.root)
        overview = saved.get(project_dir.name, signature)  # after a start: not every file of every project
        if overview is None:
            overview = project_overview(state, project)
            saved.put(project_dir.name, signature, overview, max((s[0] for s in signature if s), default=0))
        kept = (signature, overview)
        _KEPT[project_dir] = kept
    return dict(kept[1])


def _saved_overviews(root: Path) -> StampedFile:
    """The overviews saved in the projects folder, for the first list after a start (#3242).

    Args:
        root: The projects folder.

    Returns:
        The store of ``overviews.json`` (one per folder, read once).
    """
    found = _SAVED.get(root)
    if found is None:
        found = _SAVED[root] = StampedFile(root / OVERVIEWS_FILE)
    return found


def save_overviews(state: AppState, project_ids: Iterable[int]) -> None:
    """Write the overviews made since the last time, leaving out the projects that no longer exist.

    Args:
        state: The shared state of the application.
        project_ids: Every project of the workspace (readable or not).
    """
    _saved_overviews(state.store.root).save([str(i) for i in project_ids])


def forget_overview(project_dir: Path) -> None:
    """Drop the overview kept for a project folder (the project was deleted: nothing asks for it again).

    Args:
        project_dir: The project folder.
    """
    _KEPT.pop(project_dir, None)


def notes_everywhere(active: list[ImageRecord]) -> list[str]:
    """The informative checks every active image has (#2292): said once for the project, not on each card.

    Args:
        active: The active images.

    Returns:
        The checks, sorted; empty without images or when one image lacks each of them.
    """
    if not active:
        return []
    common = set(INFORMATIVE)
    for record in active:
        common &= set(record.issues)
        if not common:
            break
    return sorted(common)


def project_overview(state: AppState, project: Project) -> dict[str, Any]:
    """Project with counts and the status of each step (what the stepper shows).

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        The project with its origin, the capabilities of its task, counts and the status of each step.
    """
    project_dir = state.store.dir(project.id)
    records = Manifest(project_dir).all_readonly()  # only read: shared records (#2142)
    active = [r for r in records if r.status == ACTIVE]
    annotations = load_annotations_readonly(project_dir)
    ids = {r.id for r in active}
    # "annotated" = a reviewed label or reviewed with no objects, as in the tasks and jobs (#2720); the
    # ones with no objects are also counted apart (empty); an image with only pre-annotations waits
    images_map = annotations.images if annotations else {}
    drawing = in_progress_ids(project_dir, images_map, ids)  # neither annotated nor not annotated (#3671)
    labelled = annotated_ids(images_map, ids) - drawing
    empty = empty_ids(images_map, ids)
    preannotated = {i for i in ids if image_state(images_map, i) == "pre"}
    measured = [r for r in active if r.metrics]
    reviewed = load_reviewed(project_dir)  # a problem a person kept no longer counts (#2939)
    with_issues = [r for r in active if has_open_problem(r, reviewed)]  # informative checks are not
    if not measured:
        curation = "not_analyzed"
    elif len(measured) < len(active):
        curation = "outdated"  # images added after the last analysis
    else:
        curation = "analyzed"
    return {
        **project.as_dict(),
        "capabilities": project.task.capabilities.as_dict(),  # what the task supports (#1915)
        "segmentation_mode": project.effective_segmentation_mode(),  # the default shows for an old project
        "origin": read_origin(project_dir),  # where an imported project came from (None otherwise)
        "notes_everywhere": notes_everywhere(active),
        "counts": {
            "images": len(records),
            "active": len(active),
            "excluded": len(records) - len(active),
            "annotated": len(labelled),
            "empty": len(empty),
            "preannotated": len(preannotated),
            "in_progress": len(drawing),
            "labels": sum(len(annotations.images[i]) for i in labelled) if annotations else 0,
            "with_issues": len(with_issues),
            "analyzed": len(measured),
            "tasks": len(TaskStore(project_dir).load()),
        },
        "steps": {
            "images": "done" if active else "empty",
            "annotations": "loaded" if labelled or empty or preannotated or drawing else "none",
            "curation": curation,
        },
    }
