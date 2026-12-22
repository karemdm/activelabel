"""The images of a task: which images a task holds, in its order, and the task of each image (#339)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError, NotFoundError
from activelabel.images.manifest import ImageRecord
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore
from activelabel.workspace.tasks_store import jobs as task_jobs


def task_image_ids(project_dir: Path, task: int) -> set[str]:
    """The images of one task.

    Args:
        project_dir: Folder of the project.
        task: Id of the task.

    Returns:
        Their ids.

    Raises:
        CodedError: ``task_not_found``.
    """
    try:
        return set(TaskStore(project_dir).get(task).images)
    except TaskNotFound:
        raise NotFoundError("task_not_found", "This task does not exist.") from None


def in_task(
    project_dir: Path, records: list[ImageRecord], task: int | None, job: int | None
) -> list[ImageRecord]:
    """The images of a task, or of one job of it, in task order (all of them without a task).

    Args:
        project_dir: Folder of the project.
        records: the images of the project.
        task: the task to keep (None: no filter).
        job: the job of the task to keep (1-based; needs ``task``).

    Returns:
        The images kept.

    Raises:
        CodedError: ``task_required`` for a job without its task, ``task_not_found``, ``job_not_found``.
    """
    if job is not None and task is None:
        raise CodedError("task_required", "Give the task of the job.")
    if task is None:
        return records
    try:
        chosen = TaskStore(project_dir).get(task)
    except TaskNotFound:
        raise NotFoundError("task_not_found", "This task does not exist.") from None
    order = chosen.images
    if job is not None:
        found = [j for j in task_jobs(chosen) if j.n == job]
        if not found:
            raise NotFoundError("job_not_found", "This job does not exist.")
        order = found[0].image_ids
    by_id = {r.id: r for r in records}
    return [by_id[i] for i in order if i in by_id]


def task_of(project_dir: Path, image_ids: set[str]) -> dict[str, dict[str, Any]]:
    """The task that holds each of some images.

    Args:
        project_dir: Folder of the project.
        image_ids: The images to look for.

    Returns:
        ``{image id: {"id", "name"}}`` for the images a task holds.
    """
    return {
        image_id: {"id": found.id, "name": found.name}
        for found in TaskStore(project_dir).load()
        for image_id in found.images
        if image_id in image_ids
    }
