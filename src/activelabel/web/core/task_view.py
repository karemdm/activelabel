"""A task as the interface shows it: its counts and its jobs."""

from __future__ import annotations

from typing import Any

from activelabel.images.manifest import ACTIVE, Manifest
from activelabel.labels.model import load_annotations
from activelabel.preannotate.run import annotated_ids
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import ImageTask, jobs


def task_view(task: ImageTask, active: set[str], annotated: set[str]) -> dict[str, Any]:
    """A task for the interface: counts, ``job_count`` and its jobs (``first``/``last``: 1-based positions).

    Args:
        task: The task.
        active: Ids of the active images.
        annotated: Ids of the images with a reviewed label.

    Returns:
        The task with its counts and jobs.
    """
    ids = set(task.images)
    task_jobs = jobs(task)
    return {
        "id": task.id,
        "name": task.name,
        "created": task.created,
        "job_size": task.job_size,
        "open": task.open,
        "incomplete": task.incomplete,
        "source": task.source,
        "images": len(task.images),
        "active": len(ids & active),
        "annotated": len(ids & annotated),
        "job_count": len(task_jobs),
        "jobs": [
            {
                "n": j.n,
                "first": j.first,
                "last": j.last,
                "images": len(j.image_ids),
                "active": len(set(j.image_ids) & active),
                "annotated": len(set(j.image_ids) & annotated),
            }
            for j in task_jobs
        ],
    }


def task_sets(state: AppState, project_id: int) -> tuple[set[str], set[str]]:
    """Ids of active images and of images with at least one reviewed label (pre-annotations wait).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``(active image ids, annotated image ids)``.
    """
    project_dir = state.store.dir(project_id)
    active = {r.id for r in Manifest(project_dir).all() if r.status == ACTIVE}
    annotations = load_annotations(project_dir)
    images = annotations.images if annotations else {}
    return active, annotated_ids(images, active)


def task_for_ui(state: AppState, project_id: int, task: ImageTask) -> dict[str, Any]:
    """A task of the project as the interface shows it.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        task: The task.

    Returns:
        The task as the interface shows it.
    """
    return task_view(task, *task_sets(state, project_id))
