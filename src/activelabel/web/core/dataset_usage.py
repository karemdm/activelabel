"""Which training runs and models depend on a dataset version or on some images."""

from __future__ import annotations

from typing import Any

from activelabel.core.constants import QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.store import RunStore
from activelabel.web.core.state import AppState


def runs_using(state: AppState, project_id: int, version: int) -> tuple[list[int], list[int]]:
    """Numbers of the unfinished and of the finished training runs that use a dataset version.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        version: Number of the dataset version.

    Returns:
        ``(unfinished, finished)``: numbers of the runs that use the version.
    """
    runs = RunStore(state.store.dir(project_id))
    active: list[int] = []
    finished: list[int] = []
    for run in reversed(runs.list()):
        try:
            if runs.config(run["number"]).dataset != version:
                continue
        except (OSError, ValueError):
            continue  # a run whose configuration is unreadable cannot name its version
        (active if run["status"] in (QUEUED, RUNNING) else finished).append(run["number"])
    return active, finished


def models_using(state: AppState, project_id: int, versions: list[int], runs: list[int]) -> list[int]:
    """Numbers of the saved models trained on some versions, also when their run was deleted since.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        versions: Numbers of the dataset versions.
        runs: Numbers of the runs that used them (a model saved from one of those runs counts too).

    Returns:
        The model numbers, newest first.
    """
    return [
        m["number"]
        for m in reversed(ModelStore(state.store.dir(project_id)).list())
        if m.get("run") in runs or m.get("dataset") in versions
    ]


def prune_kept_versions(state: AppState, project_id: int) -> None:
    """Drop the kept parts of deleted versions that no saved model was trained on (they only hold image ids).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
    """
    project_dir = state.store.dir(project_id)
    used = {m["dataset"] for m in ModelStore(project_dir).list() if isinstance(m.get("dataset"), int)}
    DatasetStore(project_dir).prune_kept(used)


def versions_using_images(state: AppState, project_id: int, image_ids: set[str]) -> dict[str, Any]:
    """The dataset versions that hold any of the images, with the runs and models that depend on them.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        image_ids: Ids of the images (for example those of a task).

    Returns:
        ``{versions, details, images, active_runs, runs, models}``: the version numbers (oldest first), one
        ``{version, images}`` per version with its number of affected images, how many distinct images are
        affected, the numbers of the queued or running runs, of the finished runs, and of the models saved
        from those runs. Empty lists when no version uses the images.
    """
    store = DatasetStore(state.store.dir(project_id))
    details: list[dict[str, int]] = []
    affected: set[str] = set()
    active: list[int] = []
    finished: list[int] = []
    for card in reversed(store.versions(stale=False)):
        try:
            hit = image_ids.intersection(store.image_ids(card["version"]))
        except (DatasetNotFound, CodedError):
            continue
        if not hit:
            continue
        details.append({"version": card["version"], "images": len(hit)})
        affected |= hit
        now, done = runs_using(state, project_id, card["version"])
        active += now
        finished += done
    runs = sorted(set(finished))
    models = models_using(state, project_id, [d["version"] for d in details], runs)
    return {
        "versions": [d["version"] for d in details],
        "details": details,
        "images": len(affected),
        "active_runs": sorted(set(active)),
        "runs": runs,
        "models": models,
    }
