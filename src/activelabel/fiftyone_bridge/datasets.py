"""The names of the FiftyOne datasets of the projects and their lifecycle."""

from __future__ import annotations

import logging
import os
import threading
import uuid
from pathlib import Path

from activelabel.core.optional import fo
from activelabel.fiftyone_bridge import database
from activelabel.fiftyone_bridge import video as video_fiftyone
from activelabel.fiftyone_bridge.names import record_name, recorded_name

DATASET_PREFIX = "activelabel"  # datasets are ``<prefix>-<project id>[-<random>]``
_names_lock = threading.Lock()
log = logging.getLogger(__name__)


def _is_ours(name: str, project_dir: Path) -> bool:
    """Whether the dataset ``name`` holds the images of this project folder (judged by sample paths).

    Args:
        name: name of an existing FiftyOne dataset.
        project_dir: the project folder.

    Returns:
        True when its first sample lies inside the folder; False for an empty dataset.
    """
    sample = fo.load_dataset(name).first()
    if sample is None:  # empty: cannot tell whose it is, so it is left alone
        return False
    return Path(os.path.normcase(sample.filepath)).is_relative_to(os.path.normcase(project_dir.resolve()))


def _legacy_name(project_dir: Path, project_id: int) -> str | None:
    """The old shared name ``activelabel-<id>``, when a dataset of that name holds this project's images.

    Args:
        project_dir: the project folder.
        project_id: id of the project.

    Returns:
        The old name, or None.
    """
    legacy = f"{DATASET_PREFIX}-{project_id}"
    return legacy if fo.dataset_exists(legacy) and _is_ours(legacy, project_dir) else None


def dataset_name(project_dir: Path, project_id: int) -> str:
    """Name of the FiftyOne dataset of a project, chosen once and recorded in the project folder.

    FiftyOne has one database per machine, so two workspaces (or a test server and the real one) must
    not share the name ``activelabel-<id>``. A new project gets ``activelabel-<id>-<8 random hex>``.
    A dataset created by earlier versions under the plain name is kept under that name (renaming it
    would break open FiftyOne App tabs and edit sessions) when its samples point into this project
    folder; one that holds another workspace's images is never adopted.

    Args:
        project_dir: the project folder.
        project_id: id of the project.

    Returns:
        The dataset name.

    Raises:
        DatabaseNotStarted: FiftyOne's database did not start
            (see :func:`~activelabel.fiftyone_bridge.database.ensure`).
    """
    database.ensure()  # every use of a project's dataset starts here
    with _names_lock:
        name = recorded_name(project_dir)
        if name is None:
            name = (
                _legacy_name(project_dir, project_id)
                or f"{DATASET_PREFIX}-{project_id}-{uuid.uuid4().hex[:8]}"
            )
            record_name(project_dir, name)
        return name


def existing_dataset(project_dir: Path, project_id: int) -> fo.Dataset | None:
    """The project's dataset, or None when it was never created.

    Args:
        project_dir: the project folder.
        project_id: id of the project.

    Returns:
        The dataset, or None.
    """
    name = dataset_name(project_dir, project_id)
    return fo.load_dataset(name) if fo.dataset_exists(name) else None


def delete_dataset(project_dir: Path, project_id: int, recorded: str | None) -> bool:
    """Delete the dataset of a project that is being deleted (``project_dir`` need not exist any more).

    Only a dataset recorded for the project, or the old plain name when it holds this project's
    images, is deleted, with its video dataset (:mod:`activelabel.fiftyone_bridge.video`). Never raises:
    a failure is logged, the project is gone anyway.

    Args:
        project_dir: the folder the project had.
        project_id: its id.
        recorded: :func:`~activelabel.fiftyone_bridge.names.recorded_name` read before the folder was removed.

    Returns:
        Whether a dataset was deleted.
    """
    try:
        database.ensure()
        name = recorded or _legacy_name(project_dir, project_id)
        if name and fo.dataset_exists(video_fiftyone.video_dataset_name(name)):
            fo.delete_dataset(video_fiftyone.video_dataset_name(name))
        if name and fo.dataset_exists(name):
            fo.delete_dataset(name)
            return True
    except Exception:  # noqa: BLE001 - best effort: the project is already deleted
        log.warning("Could not delete the FiftyOne dataset of project %s", project_id, exc_info=True)
    return False
