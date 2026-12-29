"""Image operations the routers share: upload ingest and deleting images (they take the project busy)."""

from __future__ import annotations

from typing import Any

from fastapi import UploadFile

from activelabel.curation import image_records
from activelabel.curation.similarity.drawn_groups import GroupStore
from activelabel.images.ingest import ingest_files
from activelabel.images.manifest import Manifest
from activelabel.training.inference import gradcam, sam_click
from activelabel.web.core.fiftyone_follow import follow_images
from activelabel.web.core.state import AppState
from activelabel.workspace import image_removal


def ingest_uploads(manifest: Manifest, files: list[UploadFile]) -> tuple[dict[str, Any], list[str]]:
    """Store uploaded files with the ingest code; returns the report and the ids actually added, in order.

    Args:
        manifest: The image manifest of the project.
        files: The uploaded files.

    Returns:
        ``(report, ids)``: the ingest report and the ids actually added, in order.
    """
    report = ingest_files(manifest, [(f.filename or "image", f.file) for f in files])
    return report.as_dict(), report.ids


def delete_image_files(state: AppState, project_id: int, ids: list[str]) -> int:
    """Delete images for good (see :func:`activelabel.workspace.image_removal.delete_images`).

    They also leave the groups drawn on the map, so that reading the groups never writes (#1743), and the
    results of the analyses (#3647); their click-to-segment embeddings and Grad-CAM pictures are removed.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        ids: The images to delete.

    Returns:
        How many images were deleted.

    Raises:
        ApiError: 409 when a job or a training of the project is running.
    """
    with state.idle(project_id, training=True):
        project_dir = state.store.dir(project_id)
        deleted = image_removal.delete_images(project_dir, state.manifest(project_id), ids)
        GroupStore(project_dir).forget(ids)
        image_records.forget_images(project_dir, ids)
        sam_click.forget_cache(state.settings.workspace, project_id, ids)
        gradcam.forget_images(project_dir, ids)
        follow_images(state, project_id)  # their samples leave the FiftyOne dataset at once (#1828, #3647)
        return deleted
