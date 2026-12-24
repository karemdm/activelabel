"""Deleting images for good: their files, thumbnails, labels, tags and their place in a task."""

from __future__ import annotations

from pathlib import Path

from activelabel.core.safe_paths import is_safe_name
from activelabel.images.ingest import thumb_path
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.images.tags import forget_images
from activelabel.labels.model import annotations_lock, load_annotations, save_annotations
from activelabel.workspace.tasks_store import TaskStore


def delete_images(project_dir: Path, manifest: Manifest, ids: list[str]) -> int:
    """Delete images for good: files, thumbnails, annotations, tags, map vectors and their place in a task.

    Args:
        project_dir: Folder of the project.
        manifest: The images of the project.
        ids: The images to delete (ids that are not the project's are left alone).

    Returns:
        How many images were deleted.
    """
    tasks = TaskStore(project_dir)
    with tasks.locked():
        tasks.load()  # migrate first, then take the images out
        known = manifest.load()
        ids = [i for i in dict.fromkeys(ids) if i in known]  # only this project's images reach the disk
        deleted = manifest.delete(ids)
        tasks.remove_images(ids)
    for image_id in filter(is_safe_name, ids):  # an id that is a path never removes a file elsewhere (#1657)
        thumb_path(project_dir, image_id).unlink(missing_ok=True)
    with annotations_lock(project_dir):
        annotations = load_annotations(project_dir)
        if annotations and any(i in annotations.images for i in ids):
            for image_id in ids:
                annotations.images.pop(image_id, None)
            save_annotations(project_dir, annotations)
    forget_images(project_dir, ids)
    SimilarityStore(project_dir).drop_images(ids)
    return deleted
