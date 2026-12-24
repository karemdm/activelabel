"""The trash of deleted projects: list it, put a project back, or delete a copy for good (#1911).

Deleting a project moves its folder, whole, to ``projects/.deleted/<id>-<stamp>``
(:meth:`~activelabel.workspace.projects.ProjectStore.move_to_deleted`): images, annotations, versions, runs,
models and the record of its FiftyOne dataset go with it, and the dataset itself stays in FiftyOne, so a
restore under the same id gives the project back as it was. Deleting a copy for good removes the folder
(through a ``.trash-*`` folder, like before) and returns the FiftyOne dataset name for the caller to drop.
"""

from __future__ import annotations

import shutil
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from activelabel.core.errors import RecordNotFound
from activelabel.core.storage import PROJECT_FILE, DamagedFile, read_json, retry
from activelabel.fiftyone_bridge.names import recorded_name
from activelabel.training.storage import folder_size
from activelabel.workspace.projects import DELETED_NAME, STAMP_FORMAT, TRASH_PREFIX, Project, ProjectStore


class TrashCopyNotFound(RecordNotFound):
    """No deleted project with this id in the trash."""

    KIND = ("trash_copy_not_found", "This project is not in the trash any more.")


@dataclass(frozen=True)
class TrashedProject:
    """A deleted project in the trash.

    Attributes:
        id: the folder name, which names the copy.
        project_id: the id the project had (and gets back).
        name: its name (``#<id>`` when its file cannot be read).
        task: its task, or '' when its file cannot be read.
        deleted_at: when it was deleted, ISO 8601 in UTC.
        bytes: the disk it takes.
    """

    id: str
    project_id: int
    name: str
    task: str
    deleted_at: str
    bytes: int

    def as_dict(self) -> dict[str, Any]:
        """The copy as JSON-ready data.

        Returns:
            ``{id, project_id, name, task, deleted_at, bytes}``.
        """
        return {
            "id": self.id,
            "project_id": self.project_id,
            "name": self.name,
            "task": self.task,
            "deleted_at": self.deleted_at,
            "bytes": self.bytes,
        }


def read_copy(folder: Path, sizes: bool = True) -> TrashedProject | None:
    """Describe one folder of the trash.

    Args:
        folder: a child of the deleted projects folder.
        sizes: whether to add up the disk of the copy (0 when not).

    Returns:
        The copy, or None for anything a delete did not write (a file, another name).
    """
    match = DELETED_NAME.match(folder.name)
    if match is None or not folder.is_dir() or folder.is_symlink():
        return None
    try:
        stamp = datetime.strptime(match["stamp"], STAMP_FORMAT).replace(tzinfo=UTC)
    except ValueError:
        return None
    try:
        data = read_json(folder / PROJECT_FILE)
    except DamagedFile:  # still listed, by its id, so it can be deleted for good
        data = None
    project_id = int(match["project"])
    name = data.get("name") if isinstance(data, dict) else None
    task = data.get("task") if isinstance(data, dict) else None
    return TrashedProject(
        folder.name,
        project_id,
        name if isinstance(name, str) and name else f"#{project_id}",
        task if isinstance(task, str) else "",
        stamp.isoformat(timespec="seconds").replace("+00:00", "Z"),
        folder_size(folder) if sizes else 0,
    )


def list_trash(store: ProjectStore, sizes: bool = True) -> list[TrashedProject]:
    """List the deleted projects, the last deleted first.

    Args:
        store: the projects of the workspace.
        sizes: whether to add up the disk of each copy.

    Returns:
        The copies in the trash.
    """
    if not store.deleted_dir.is_dir():
        return []
    found = (read_copy(child, sizes) for child in store.deleted_dir.iterdir())
    copies = [item for item in found if item is not None]
    return sorted(copies, key=lambda item: (item.deleted_at, item.id), reverse=True)


def find_copy(store: ProjectStore, copy_id: str) -> TrashedProject:
    """Find one copy of the trash by its id.

    Args:
        store: the projects of the workspace.
        copy_id: the folder name.

    Returns:
        The copy (without its size).

    Raises:
        TrashCopyNotFound: if the trash holds no such copy.
    """
    item = read_copy(store.deleted_dir / copy_id, sizes=False) if DELETED_NAME.match(copy_id) else None
    if item is None:
        raise TrashCopyNotFound(copy_id)
    return item


def restore(store: ProjectStore, copy_id: str, name: str | None = None) -> Project:
    """Put a deleted project back in the list, under its own id and, by default, its own name.

    Args:
        store: the projects of the workspace.
        copy_id: the copy.
        name: the name to restore it under (when another project took its name), or None.

    Returns:
        The restored project.

    Raises:
        TrashCopyNotFound: if the trash holds no such copy.
        ConflictError: ``project_in_list`` when a project with its id is in the list.
        CodedError: ``project_name_taken`` and the other name checks.
    """
    item = find_copy(store, copy_id)
    return store.restore(store.deleted_dir / item.id, item.project_id, name)


def delete_copy(store: ProjectStore, copy_id: str) -> tuple[int, str | None]:
    """Delete one copy for good.

    The folder is renamed to ``.trash-<id>-<random>`` first (the copy is then out of the trash in one step)
    and removed; files that Windows keeps open stay there until
    :meth:`~activelabel.workspace.projects.ProjectStore.purge_trash` runs at the next start.

    Args:
        store: the projects of the workspace.
        copy_id: the copy.

    Returns:
        The id the project had and the name of its FiftyOne dataset (None when it never had one), which
        the caller deletes.

    Raises:
        TrashCopyNotFound: if the trash holds no such copy.
        PermissionError: the folder could not be renamed (the copy stays in the trash).
    """
    item = find_copy(store, copy_id)
    folder = store.deleted_dir / item.id
    recorded = recorded_name(folder)
    doomed = store.root / f"{TRASH_PREFIX}{item.project_id}-{uuid.uuid4().hex}"
    retry(lambda: folder.rename(doomed))
    shutil.rmtree(doomed, ignore_errors=True)
    return item.project_id, recorded
