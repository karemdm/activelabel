"""When the annotator of the application last saved labels in each task (``annotator_edits.json``)."""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import DamagedFile, now, read_json, write_json
from activelabel.workspace.tasks_store import TaskStore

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


def baseline(project_dir: Path, task_ids: Iterable[int], at: str) -> dict[int, str]:
    """The last edit of tasks with labels that came without a session, fixed the first time it is asked.

    The time is kept per task (``annotator_edits_baseline.json``), so a later save in another task does
    not move it (#4402).

    Args:
        project_dir: Folder of the project.
        task_ids: The tasks that need a time.
        at: The time to keep for the tasks that have none yet (the last write of the labels of the project).

    Returns:
        ``{task id: ISO time}`` for each of the given tasks.
    """
    path = project_dir / "annotator_edits_baseline.json"
    wanted = list(task_ids)
    with _lock_for(path):
        kept = read_json(path) or {}
        missing = [t for t in wanted if str(t) not in kept]
        if missing and at:
            kept.update({str(t): at for t in missing})
            write_json(path, kept, indent=None)
    return {t: str(kept[str(t)]) for t in wanted if str(t) in kept}
