"""Images excluded, restored or deleted while the project is open in FiftyOne reach its dataset (#1828).

The work runs in a thread of its own, not as a job: a job would hold the project busy and refuse the next
deletion for a moment. Without an App of this server showing the project nothing is done: opening it
rewrites the whole dataset anyway.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

from activelabel.core.optional import FIFTYONE
from activelabel.fiftyone_bridge import app, follow
from activelabel.fiftyone_bridge import datasets as bridge_datasets
from activelabel.images.manifest import Manifest
from activelabel.web.core.state import AppState

LOG = logging.getLogger(__name__)
_LOCK = threading.Lock()  # one update at a time: two deletions in a row are applied in order


def follow_images(state: AppState, project_id: int) -> bool:
    """Bring the images' changes to the project's FiftyOne dataset when its App may be showing it.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        True when the update was started (in the background).
    """
    if not FIFTYONE or not app.has_session():
        return False
    project_dir = state.store.dir(project_id)
    thread = threading.Thread(
        target=update_dataset,
        args=(project_dir, project_id, state.manifest(project_id)),
        name=f"fiftyone-follow-{project_id}",
        daemon=True,
    )
    thread.start()
    return True


def update_dataset(project_dir: Path, project_id: int, manifest: Manifest) -> dict[str, int] | None:
    """Update the dataset while the App shows it, then make the App read it again (never raises).

    Args:
        project_dir: Folder of the project.
        project_id: Id of the project.
        manifest: The images of the project.

    Returns:
        ``{removed, changed}``, or None when the App shows another dataset or the update failed (logged).
    """
    with _LOCK:
        try:
            name = bridge_datasets.dataset_name(project_dir, project_id)
            if app.shown_dataset() != name:
                return None
            dataset = bridge_datasets.existing_dataset(project_dir, project_id)
            if dataset is None:
                return None
            done = follow.follow_images(dataset, manifest)
            app.refresh_app(dataset)
            return done
        except Exception:  # noqa: BLE001 - the next opening of FiftyOne rewrites the dataset anyway
            LOG.warning(
                "The FiftyOne dataset of project %s could not follow its images", project_id, exc_info=True
            )
            return None
