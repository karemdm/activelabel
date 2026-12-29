"""Images excluded, restored or deleted reach the project's FiftyOne dataset at once (#1828, #3647).

The work runs in a thread of its own, not as a job: a job would hold the project busy and refuse the next
deletion for a moment. It runs whenever the project has a dataset, App open or not, so the samples of deleted
images never stay in FiftyOne's database; a project that never used FiftyOne has none and starts nothing. An
App of this server that shows the project reads it again. When the update fails (logged), the next opening in
FiftyOne rewrites the whole dataset, and deleting the project drops it.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

from activelabel.core.optional import FIFTYONE
from activelabel.fiftyone_bridge import app, follow
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.fiftyone_bridge.names import recorded_name
from activelabel.images.manifest import Manifest
from activelabel.web.core.state import AppState

LOG = logging.getLogger(__name__)
_LOCK = threading.Lock()  # one update at a time: two deletions in a row are applied in order


def follow_images(state: AppState, project_id: int) -> bool:
    """Bring the images' changes to the project's FiftyOne dataset, when the project has one.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        True when the update was started (in the background); False without FiftyOne or when the project never
        made a dataset (FiftyOne is not even imported then).
    """
    project_dir = state.store.dir(project_id)
    if not FIFTYONE or recorded_name(project_dir) is None:
        return False
    thread = threading.Thread(
        target=update_dataset,
        args=(project_dir, project_id, state.manifest(project_id)),
        name=f"fiftyone-follow-{project_id}",
        daemon=True,
    )
    thread.start()
    return True


def update_dataset(project_dir: Path, project_id: int, manifest: Manifest) -> dict[str, int] | None:
    """Update the dataset, then make an App that shows it read it again (never raises).

    Args:
        project_dir: Folder of the project.
        project_id: Id of the project.
        manifest: The images of the project.

    Returns:
        ``{removed, changed}``, or None when the project has no dataset or the update failed (logged).
    """
    with _LOCK:
        try:
            dataset = bridge_datasets.existing_dataset(project_dir, project_id)
            if dataset is None:
                return None
            done = follow.follow_images(dataset, manifest)
            if app.shown_dataset() == dataset.name:
                app.refresh_app(dataset)
            return done
        except Exception:  # noqa: BLE001 - the next opening of FiftyOne rewrites the dataset anyway
            LOG.warning(
                "The FiftyOne dataset of project %s could not follow its images", project_id, exc_info=True
            )
            return None
