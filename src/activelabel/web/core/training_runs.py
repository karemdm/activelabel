"""Creating and describing training runs: the checked configuration, the queued run and its summary."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from activelabel.core.constants import CHECKPOINT, DONE, QUEUED
from activelabel.datasets.store import DatasetNotFound, DatasetStore, sizes_of
from activelabel.training.catalog import augmentations
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment import devices
from activelabel.training.environment.licences import (
    LicenceNotAccepted,
    LicenceStore,
    licence_of_model,
)
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.runs.config import (
    ConfigError,
    RunConfig,
    validate,
)
from activelabel.training.runs.quality import quality_alerts
from activelabel.training.runs.reading import best_reading, reading
from activelabel.training.runs.store import RunStore
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
CONFIG_MESSAGES = {
    "config_missing": "The configuration file of this run is missing.",
    "config_damaged": "The configuration file of this run is damaged.",
}
#: Fields of a stored warning of a run.
WARNING_KEYS = ("code", "params", "message")


def start_run(state: AppState, project_id: int, number: int) -> None:
    """Hand a queued run to the runner (it starts when no other run is running).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        number: Number of the run.
    """
    state.runner.enqueue(project_id, number)


def run_store(state: AppState, project_id: int) -> RunStore:
    """The run store of a project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The run store of the project.
    """
    state.project(project_id)
    return RunStore(state.store.dir(project_id))


def _warnings(run: dict[str, Any]) -> list[dict[str, Any]]:
    """The warnings of a run as ``{code, params, message}`` (runs made before the codes kept plain text).

    Args:
        run: The run record.

    Returns:
        The warnings; an old text warning has ``code`` "" and empty ``params``.
    """
    out = []
    for warning in run.get("warnings") or []:
        if isinstance(warning, dict):
            out.append(
                {
                    "code": "",
                    "params": {},
                    "message": "",
                    **{k: warning[k] for k in warning if k in WARNING_KEYS},
                }
            )
        else:
            out.append({"code": "", "params": {}, "message": str(warning)})
    return out


def with_queue_place(run: dict[str, Any], places: dict[int, int]) -> dict[str, Any]:
    """A run with its place in the queue, read from the runner (it is not written in ``run.json``).

    Args:
        run: The run record.
        places: The place of each waiting run by number (``TrainingRunner.queue_positions``).

    Returns:
        The run with ``queue_position``: from 1 while it waits, ``None`` otherwise.
    """
    return {**run, "queue_position": places.get(run["number"]) if run.get("status") == QUEUED else None}


def leak_alerts(project_dir: Path, version: int) -> list[dict[str, Any]]:
    """The alert that a version's test part shares near-identical images with other parts (#2818).

    The version's leak report is the last one saved: reading the trainings never starts a check (#4525); the
    screen of the data split versions does, once the curation measured more images.

    Args:
        project_dir: Folder of the project.
        version: The dataset version.

    Returns:
        ``[{code: "test_leaks", params: {pairs, version}}]`` when some pair has an image in the test part,
        else an empty list.
    """
    report = DatasetStore(project_dir).leaks(version, recheck=False) or {}
    pairs = sum(x["pairs"] for x in report.get("by_parts") or [] if "test" in x["parts"])
    return [{"code": "test_leaks", "params": {"pairs": pairs, "version": version}}] if pairs else []


def version_leak_alerts(store: RunStore, version: int) -> list[dict[str, Any]]:
    """The :func:`leak_alerts` of the version a run trained on (its test score is optimistic).

    Args:
        store: The run store of the project.
        version: The dataset version the run trained on.

    Returns:
        The alert, or an empty list.
    """
    return leak_alerts(store.dir.parent, version)


def _selected_by_norm(store: RunStore, run: dict[str, Any], metric: str) -> dict[str, Any]:
    """An old regression run, shown by its normalized error (#3262).

    A finished run made before ``selection`` was recorded keeps, as its best value, the mean RMSE or
    MAE of its targets in their own units (units mixed). Its results already say which value selected
    the epoch (``rmse_norm``, ``mae_norm``) and hold it: the list shows that one, as for a new run.

    Args:
        store: The run store.
        run: The run record.
        metric: The metric of the run's configuration.

    Returns:
        The run with ``selection`` and the normalized value as ``best``, or the run unchanged.
    """
    if run.get("selection") or run.get("status") != DONE or metric not in ("rmse", "mae"):
        return run
    results = store.results(run["number"]) or {}
    selection = results.get("selection")
    value = (results.get("val") or {}).get(selection) if selection else None
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return run
    return {**run, "selection": selection, "best": {**(run.get("best") or {}), "value": value}}


def run_summary(store: RunStore, run: dict[str, Any]) -> dict[str, Any]:
    """A run with the main fields of its configuration.

    When ``config.yaml`` cannot be read the run has ``config_error`` (``config_missing`` or
    ``config_damaged``) and a plain ``config_message``; the detail (which may name a path) goes to the log.

    Args:
        store: The run store.
        run: The run record.

    Returns:
        The run with the main fields of its configuration; ``warnings`` as ``{code, params, message}``
        and ``error_code`` / ``error_params`` (empty when the failure has no code), for the translations;
        ``models`` (the models the run trains: one unless a grid varies the model); ``has_checkpoint`` (its
        ``last.pt`` is still there, so it can be resumed: the storage cleanup may have removed it);
        ``alerts`` as ``{code, params}`` (a finished run made before the alerts gets them from its results,
        without the validation size check), with :func:`version_leak_alerts` of its version.
    """
    alerts = run.get("alerts")
    if alerts is None and run.get("status") == DONE:
        alerts = quality_alerts(store.results(run["number"]), store.metrics(run["number"]))
    run = {
        **run,
        "alerts": alerts or [],
        "warnings": _warnings(run),
        "error_code": run.get("error_code") or "",
        "error_params": run.get("error_params") or {},
        "has_checkpoint": (store.path(run["number"]) / CHECKPOINT).exists(),
    }
    try:
        config = store.config(run["number"])
    except (OSError, ValueError) as exc:  # a missing or damaged config.yaml must not hide every run
        LOG.warning("Run %s: unreadable config.yaml: %s", run["number"], exc)
        code = "config_missing" if isinstance(exc, FileNotFoundError) else "config_damaged"
        return {**run, "config_error": code, "config_message": CONFIG_MESSAGES[code]}
    leaks = version_leak_alerts(store, config.dataset) if run.get("status") == DONE else []
    run = _selected_by_norm(store, run, config.metric)
    metric = run.get("selection") or config.metric
    return {
        **run,
        "best": _best_with_reading(store, run, metric, config.dataset),
        "alerts": [*run["alerts"], *leaks],
        "model": config.model,
        "models": config.model_ids(),
        "dataset": config.dataset,
        "fold": config.fold,
        "start": config.start,
        "mode": config.mode,
        # the value the run is selected and shown by: a regression of two targets or more is ranked by its
        # normalized error (``rmse_norm``, #2598), the error in mixed units would weigh grams over years
        "metric": metric,
        "augmentations": config.augmentations,
    }


def _best_with_reading(store: RunStore, run: dict[str, Any], metric: str, version: int) -> Any:
    """The best result of a run with its interval and the images it was measured on (#4102).

    A finished run reads it from its results; a run not finished (paused, stopped, still training) has no
    results yet, so its best epoch is read over the validation images of its version (#4623).

    Args:
        store: The run store.
        run: The run record.
        metric: The metric the run is selected by.
        version: The dataset version the run trains on.

    Returns:
        ``best`` with ``n``, ``low``, ``high``, ``interval``, ``short`` and ``floor`` of its validation part
        when it has them; ``best`` as it is otherwise.
    """
    best = run.get("best")
    if not isinstance(best, dict) or run.get("children"):
        return best
    if run.get("status") == DONE:
        found = best_reading(store.results(run["number"]), metric, best.get("value"))
    else:
        found = reading({metric: best.get("value"), "images": _validation_images(store, version)}, metric)
    return {**best, **{k: v for k, v in found.items() if k != "value"}} if found else best


def _validation_images(store: RunStore, version: int) -> int | None:
    """The validation images of a dataset version.

    Args:
        store: The run store of the project.
        version: The version number.

    Returns:
        Its validation size; ``None`` for a K-fold version (each fold checks on another part), a version
        deleted or unreadable.
    """
    try:
        sizes = sizes_of(DatasetStore(store.dir.parent).read_without_labels(version))
    except (DatasetNotFound, OSError, ValueError, KeyError):
        return None
    val = sizes.get("val")
    return val if isinstance(val, int) and not isinstance(val, bool) and val > 0 else None


def dataset_version(state: AppState, project: Project, number: int) -> dict[str, Any]:
    """One dataset version of the project.

    Args:
        state: The shared state of the application.
        project: The project.
        number: The version number.

    Returns:
        The version record.

    Raises:
        ApiError: 404 ``dataset_not_found`` when the project has no such version.
    """
    return DatasetStore(state.store.dir(project.id)).get(number)


def checked_config(state: AppState, project: Project, config: RunConfig, licences: bool = True) -> RunConfig:
    """Validate against the catalog and the dataset version; fill in its fingerprint.

    Args:
        state: The shared state of the application.
        project: The project.
        config: The configuration to check.
        licences: whether the licenses of the models must have been accepted (the plan of a run reports
            them apart).

    Returns:
        The configuration, validated and with the dataset fingerprint.

    Raises:
        ApiError: the dataset or the configuration is not right.
    """
    version = dataset_version(state, project, config.dataset)
    if version["type"] != project.task.value:
        raise ApiError(400, "dataset_wrong_type", "This dataset version was made for another project type.")
    try:
        checked = validate(
            config, project.task.value, len(version["folds"] or []), project.effective_segmentation_mode()
        )
    except ConfigError as error:
        raise bad_request(error) from None
    if checked.augmentations is not None and project.task.value == "keypoints":
        try:  # a flip with no pairs of its own takes the ones of the dataset version (#315)
            augmentations.with_default_pairs(
                checked.augmentations, "keypoints", (version.get("keypoints") or {}).get("flip_pairs")
            )
        except augmentations.AugmentationError as error:
            raise bad_request(error) from None
    specs = [m for i in checked.model_ids() if (m := get_model(i)) is not None]
    needed = [lc for m in specs if (lc := licence_of_model(m)) is not None]
    if needed and licences:  # every model of a grid needs its license accepted (#730)
        try:
            LicenceStore(state.settings.workspace).require(list({lc.id: lc for lc in needed}.values()))
        except LicenceNotAccepted as error:
            raise bad_request(error) from None
    if version.get("incomplete"):
        raise ApiError(
            400,
            "dataset_incomplete",
            "Some images of this dataset version were deleted from the project: make a new version.",
        )
    gone = [c for c in version["classes"] if c not in project.classes]
    if gone:  # the version is frozen: the way out is a new version, not a model with classes nobody can use
        raise ApiError(
            400,
            "dataset_classes_removed",
            f"This dataset version has classes the project no longer has ({', '.join(gone[:5])}): "
            "make a new version.",
            classes=gone,
        )
    if not version.get("folds") and not (version.get("sizes") or {}).get("train"):
        raise ApiError(
            400,
            "dataset_train_empty",
            "The training part of this dataset version has no images: make another one.",
        )
    if not version.get("folds") and not (version.get("sizes") or {}).get("val"):
        raise ApiError(
            400,
            "dataset_no_validation",
            "This dataset version has no validation images: make a version with validation.",
        )
    checked.dataset_fingerprint = version["fingerprint"]
    return checked


def check_device(state: AppState, choice: Any) -> str:
    """The device a run asks for, checked against this computer.

    Args:
        state: The shared state of the application.
        choice: The requested device (``None`` means ``auto``).

    Returns:
        The device choice to store.

    Raises:
        ApiError: 400 when the device is unknown or not available on this computer.
    """
    try:
        return devices.check_here(choice, state.settings.workspace)
    except devices.DeviceError as error:
        raise bad_request(error) from None


def queue_run(state: AppState, project: Project, config: RunConfig, device: str = "auto") -> dict[str, Any]:
    """Store a validated configuration as a queued run and hand it to the runner.

    Args:
        state: The shared state of the application.
        project: The project.
        config: The validated configuration.
        device: The checked device choice of the run.

    Returns:
        The new run, queued.

    Raises:
        ApiError: the configuration is not right.
        TrainingEnvError: the training environment would be in a folder too long
            for Windows (``path_too_long``).
    """
    store = run_store(state, project.id)
    TrainingEnvironment(
        state.settings.workspace
    ).check_path()  # a folder Windows would refuse: no run to fail
    # A delete or restore waits, no run is stored on a deleted project, and the version is checked and used
    # in one step: deleting it (also under this lock) cannot slip in between.
    with state.starting(project.id):
        checked = checked_config(state, project, config)
        run = store.create(checked, device)
        start_run(state, project.id, run["number"])
        return run_summary(store, store.get(run["number"]))  # a delete cannot move the folder meanwhile
