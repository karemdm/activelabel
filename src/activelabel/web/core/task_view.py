"""A task as the interface shows it: its counts and its jobs."""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Any

from activelabel.annotations.in_progress import in_progress_ids, in_progress_path
from activelabel.core.storage import cached_build
from activelabel.images.manifest import Manifest
from activelabel.labels.model import annotations_path, is_preannotation, load_annotations_readonly
from activelabel.preannotate.run import annotated_ids
from activelabel.web.core.state import AppState
from activelabel.workspace.tasks_store import ImageTask, jobs


def task_view(
    task: ImageTask,
    active: frozenset[str] | set[str],
    annotated: frozenset[str] | set[str],
    waiting: frozenset[str] | set[str] | None = None,
) -> dict[str, Any]:
    """A task for the interface: counts, ``job_count`` and its jobs (``first``/``last``: 1-based positions).

    Args:
        task: The task.
        active: Ids of the active images.
        annotated: Ids of the annotated images (a reviewed label, not in progress).
        waiting: Ids of the active images with a pre-annotation to review (the images of the review).

    Returns:
        The task with its counts and jobs (``waiting``: its images with a pre-annotation to review, #1807).
    """
    waiting = waiting or frozenset()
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
        "waiting": len(ids & waiting),
        "job_count": len(task_jobs),
        "jobs": [
            {
                "n": j.n,
                "first": j.first,
                "last": j.last,
                "images": len(j.image_ids),
                "active": len(set(j.image_ids) & active),
                "annotated": len(set(j.image_ids) & annotated),
                "waiting": len(set(j.image_ids) & waiting),
            }
            for j in task_jobs
        ],
    }


def task_sets(state: AppState, project_id: int) -> tuple[frozenset[str], frozenset[str], frozenset[str]]:
    """Ids of active images, of annotated images (not those to review or in progress) and of those to review.

    Kept until ``images.json``, the annotations or the images in progress change (#1959, #3671): every page of
    tasks and jobs reads them.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``(active image ids, annotated image ids, active images with a pre-annotation to review)``.
    """
    project_dir = state.store.dir(project_id)
    paths = (Manifest(project_dir).path, annotations_path(project_dir), in_progress_path(project_dir))
    return cached_build(paths, partial(_sets, project_dir), "task_sets")


def _sets(project_dir: Path) -> tuple[frozenset[str], frozenset[str], frozenset[str]]:
    """The three sets of :func:`task_sets`, read from the files.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``(active image ids, annotated image ids, active images with a pre-annotation to review)``.
    """
    active = frozenset(Manifest(project_dir).active_ids())
    annotations = load_annotations_readonly(project_dir)
    images = annotations.images if annotations else {}
    waiting = frozenset(i for i in active if any(is_preannotation(lb) for lb in images.get(i, [])))
    done = annotated_ids(images, active) - in_progress_ids(project_dir, images, active)  # #3671
    return active, frozenset(done), waiting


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
