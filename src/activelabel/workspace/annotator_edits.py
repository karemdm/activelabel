"""When the annotator of the application last saved labels in each task (``annotator_edits.json``)."""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import DamagedFile, now, read_json, write_json
from activelabel.labels.history import load_history
from activelabel.workspace.tasks_store import ImageTask, TaskStore

_lock_for = folder_lock_registry()


def record(project_dir: Path, image_id: str) -> None:
    """Notes that the labels of an image were saved just now, on the task that holds the image.

    Nothing is noted while ``tasks.json`` is damaged: the screens that read the tasks report it.

    Args:
        project_dir: Folder of the project.
        image_id: The image whose labels were saved.
    """
    try:
        task = TaskStore(project_dir).task_of(image_id)
    except DamagedFile:
        return
    if task is None:
        return
    path = project_dir / "annotator_edits.json"
    with _lock_for(path):
        edits = read_json(path) or {}
        edits[str(task.id)] = now()
        write_json(path, edits, indent=None)


def latest(project_dir: Path) -> dict[int, str]:
    """The time of the last save of each task.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{task id: ISO time}`` for the tasks that had a save.
    """
    edits = read_json(project_dir / "annotator_edits.json") or {}
    return {int(task): str(at) for task, at in edits.items()}


def labels_changed(project_dir: Path, tasks: Iterable[ImageTask]) -> dict[int, str]:
    """When the labels of each task last changed without a session: read only, nothing is written (#4402).

    The time is the newest stamp or class change of the task's images in ``label_history.json``, or the
    creation of the task when its images have none (an old project), so a save in another task does not
    move it.

    Args:
        project_dir: Folder of the project.
        tasks: The tasks that need a time.

    Returns:
        ``{task id: ISO time}`` for each of the given tasks that has one.
    """
    entries = load_history(project_dir)
    found: dict[int, str] = {}
    for task in tasks:
        times = [_newest(entries.get(image) or {}) for image in task.images]
        at = max((t for t in times if t), default="") or task.created
        if at:
            found[task.id] = at
    return found


def _newest(entry: dict[str, Any]) -> str:
    """The newest change of the labels of one image in its history entry.

    Args:
        entry: The entry of the image in ``label_history.json``.

    Returns:
        The ISO time of its newest stamp or class change, or an empty text when it has none.
    """
    stamps = entry.get("stamps")
    history = entry.get("history")
    stamps = stamps if isinstance(stamps, dict) else {}
    history = history if isinstance(history, list) else []
    times = [s.get("at") for s in stamps.values() if isinstance(s, dict)]
    times += [h.get("replaced_at") for h in history if isinstance(h, dict)]
    return max((str(t) for t in times if t), default="")
