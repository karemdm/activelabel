"""FiftyOne endpoints: open the project in the App and pull the exclusions (see docs/DESIGN.md)."""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Any

from fastapi import APIRouter

from activelabel.core.constants import DATASET_STEPS, PROGRESS_STEPS
from activelabel.fiftyone_bridge import app, push, views
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import (
    load_annotations,
)
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError, need_fiftyone
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import TaskNotFound, TaskStore

router = APIRouter(prefix="/api")


# -- FiftyOne -------------------------------------------------------------------
class OpenFiftyOne(Body):
    """Body of POST /projects/{id}/fiftyone."""

    view: str | None = None
    task: int | None = None  # open this task (saved view ``task-<id>``)
    job: int | None = None  # with ``task``: only this job (view built on demand)


def _open_fiftyone_job(
    project: Project,
    manifest: Manifest,
    project_dir: Path,
    view: str | None,
    task_id: int | None,
    job_no: int | None,
    progress: Progress,
) -> dict[str, Any]:
    """Body of the ``fiftyone`` job: refresh the project's dataset and launch the FiftyOne App.

    Args:
        project: The project to open.
        manifest: The image manifest of the project.
        project_dir: Folder of the project.
        view: Name of the view to open (the whole dataset when ``None``).
        task_id: Restrict the view to this task, when given.
        job_no: Restrict the view to this job of the task, when given.
        progress: Where the job reports its progress.

    Returns:
        ``{url, view, step}``: the address of the App and the view opened.
    """
    progress.update(done=0, total=PROGRESS_STEPS, message="Preparing the FiftyOne dataset")
    dataset = push.sync_dataset(
        project,
        manifest,
        load_annotations(project_dir),
        on_progress=progress.share(0, DATASET_STEPS, "Preparing the FiftyOne dataset"),
    )
    progress.update(done=DATASET_STEPS + 5, message="Opening the FiftyOne App")
    url = app.launch_app(dataset, view, task=task_id, job=job_no)
    progress.update(done=PROGRESS_STEPS)
    return {"url": url, "view": view or "", "step": "curation"}


@router.post("/projects/{project_id}/fiftyone")
def open_fiftyone(
    project_id: int, body: OpenFiftyOne | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Refresh the project's FiftyOne dataset and open the App (job; returns the URL as its result).

    Args:
        project_id: Id of the project.
        body: The view, task and job to open.
        state: The shared state of the application.

    Returns:
        The queued job (id and state), or the same one already queued or running; its result is read from
        the job when it finishes.
    """
    project = state.project(project_id)
    need_fiftyone()
    manifest = state.manifest(project_id)
    project_dir = state.store.dir(project_id)
    view = body.view if body else None
    task_id = body.task if body else None
    job_no = body.job if body else None
    if task_id is not None:
        try:
            TaskStore(project_dir).get(task_id)
        except TaskNotFound:
            raise ApiError(404, "task_not_found", "This task does not exist.") from None
    job = partial(_open_fiftyone_job, project, manifest, project_dir, view, task_id, job_no)
    params = {"view": view, "task": task_id, "job": job_no}
    return state.jobs.submit_once(project_id, "fiftyone", job, params).as_dict()


@router.post("/projects/{project_id}/fiftyone/pull-exclusions")
def pull_exclusions(project_id: int, state: AppState = STATE) -> dict[str, int]:
    """Exclude the images tagged ``exclude`` in the FiftyOne App.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{excluded}``: how many images were excluded.
    """
    state.project(project_id)
    need_fiftyone()
    manifest = state.manifest(project_id)
    dataset = bridge_datasets.existing_dataset(state.store.dir(project_id), project_id)
    if dataset is None:
        raise ApiError(
            400,
            "fiftyone_not_opened",
            "Open the project in FiftyOne first, tag images with 'exclude', then try again.",
        )
    return {"excluded": views.pull_exclusions(dataset, manifest)}
