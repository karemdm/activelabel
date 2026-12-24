"""Keeping a FiftyOne dataset in step with images excluded, restored or deleted in ActiveLabel (#1828).

Opening the project in FiftyOne rewrites the whole dataset
(:func:`activelabel.fiftyone_bridge.push.sync_dataset`); while its App is open, a change made in ActiveLabel
is brought over at once by :func:`follow_images`, which touches only the samples whose image changed.
"""

from __future__ import annotations

from typing import Any

from activelabel.core.constants import EXCLUDED
from activelabel.core.optional import fo
from activelabel.fiftyone_bridge.edits import EXCLUDED_TAG
from activelabel.images.manifest import Manifest


def follow_images(dataset: fo.Dataset, manifest: Manifest) -> dict[str, int]:
    """Remove the samples of deleted images and give the others the status of their image now.

    Args:
        dataset: The project's dataset.
        manifest: The images of the project.

    Returns:
        ``{removed, changed}``: samples removed, samples whose status (and ``excluded`` tag) changed.
    """
    status = {record.id: record.status for record in manifest.all()}
    rows = zip(dataset.values("id"), dataset.values("image_id"), dataset.values("status"), strict=True)
    gone: list[str] = []
    changed: dict[str, str] = {}
    for sample_id, image_id, saved in rows:
        if image_id not in status:
            gone.append(sample_id)
        elif saved != status[image_id]:
            changed[sample_id] = status[image_id]
    if gone:
        dataset.delete_samples(gone)
    if changed:
        for sample in dataset.select(list(changed)).iter_samples(autosave=True):
            _set_status(sample, changed[sample.id])
    return {"removed": len(gone), "changed": len(changed)}


def _set_status(sample: Any, status: str) -> None:
    """Give a sample the status of its image, with the ``excluded`` tag when it is excluded.

    Args:
        sample: The sample (saved by the caller).
        status: The status of its image.
    """
    sample["status"] = status
    tags = [t for t in sample.tags if t != EXCLUDED_TAG]
    sample.tags = [*tags, EXCLUDED_TAG] if status == EXCLUDED else tags
