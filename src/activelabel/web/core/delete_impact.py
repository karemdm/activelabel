"""What deleting a project takes with it, asked before the confirmation dialog opens (#1826)."""

from __future__ import annotations

from typing import Any

from activelabel.datasets.store import DatasetStore
from activelabel.fiftyone_bridge.names import recorded_name
from activelabel.images.video import VideoStore
from activelabel.training import storage
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.store import RunStore
from activelabel.web.core.export_jobs import project_zips
from activelabel.web.core.project_overview import project_overview_cached
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project


def busy_activity(state: AppState, project_id: int) -> dict[str, str] | None:
    """The activity that keeps a project from being deleted (a job, a training run, an export...).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``{kind}`` of the first queued or running activity (the interface translates it), or None when the
        project is idle.
    """
    jobs = state.jobs.active(project_id)
    if jobs:
        return {"kind": jobs[0].kind}
    if state.runner.has_active(project_id):
        items = state.scheduler.snapshot(project_id)["items"]
        return {"kind": str(items[0].get("kind") or "training") if items else "training"}
    return None


def delete_impact(state: AppState, project: Project) -> dict[str, Any]:
    """The numbers the delete dialog of a project shows, and the activity that blocks it.

    Args:
        state: The shared state of the application.
        project: The project.

    Returns:
        ``{images, annotated, labels, tasks, videos, versions, runs, models, exports, fiftyone, bytes,
        busy}``:
        ``exports`` are the zips still downloadable (removed with the project, not kept in the trash),
        ``fiftyone`` whether a FiftyOne dataset is recorded for the project, ``bytes`` the disk of the project
        folder, which is what the trash keeps (without the export zips), ``busy`` the activity that refuses
        the deletion (:func:`busy_activity`) or None.
    """
    folder = state.store.dir(project.id)
    counts = project_overview_cached(state, project)["counts"]
    return {
        "images": counts["images"],
        "annotated": counts["annotated"],
        "labels": counts["labels"],
        "tasks": counts["tasks"],
        "videos": len(VideoStore(folder).list()),
        "versions": DatasetStore(folder).total(),
        "runs": len(RunStore(folder).list()),
        "models": len(ModelStore(folder).list()),
        "exports": len(project_zips(state, project.id)),
        "fiftyone": bool(recorded_name(folder)),
        "bytes": sum(storage.usage(folder).values()),
        "busy": busy_activity(state, project.id),
    }
