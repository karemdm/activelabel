"""HTTP API of the training runs: the list, creation, plan and CSV exports (see docs/TRAINING.md)."""

from __future__ import annotations

import logging
import math
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response

from activelabel.core.textcheck import message_of
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.i18n import pick_language
from activelabel.jobs.jobs import DONE
from activelabel.training.catalog import augmentations
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment import devices
from activelabel.training.environment.licences import (
    Licence,
    LicenceNotAccepted,
    LicenceStore,
    licence_of_model,
)
from activelabel.training.environment.setup import TrainingEnvError, TrainingEnvironment
from activelabel.training.models.store import WEIGHTS, ModelStore
from activelabel.training.runs import plan, review
from activelabel.training.runs.config import (
    MAX_GRID,
    WARN_GRID,
    ConfigError,
    RunConfig,
    double_compensations,
    validate,
)
from activelabel.training.runs.csv import metrics_csv, run_row, runs_csv
from activelabel.training.runs.quality import quality_alerts
from activelabel.training.runs.store import RunNotFound, RunStore
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.pages import LANG_COOKIE
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
CONFIG_MESSAGES = {
    "config_missing": "The configuration file of this run is missing.",
    "config_damaged": "The configuration file of this run is damaged.",
}
#: Fields of a stored warning of a run.
WARNING_KEYS = ("code", "params", "message")

CSV_TYPE = "text/csv; charset=utf-8"

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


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
        without the validation size check).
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
        "has_checkpoint": (store.path(run["number"]) / "last.pt").exists(),
    }
    try:
        config = store.config(run["number"])
    except (OSError, ValueError) as exc:  # a missing or damaged config.yaml must not hide every run
        LOG.warning("Run %s: unreadable config.yaml: %s", run["number"], exc)
        code = "config_missing" if isinstance(exc, FileNotFoundError) else "config_damaged"
        return {**run, "config_error": code, "config_message": CONFIG_MESSAGES[code]}
    return {
        **run,
        "model": config.model,
        "models": config.model_ids(),
        "dataset": config.dataset,
        "fold": config.fold,
        "start": config.start,
        "mode": config.mode,
        "metric": config.metric,
        "augmentations": config.augmentations,
    }


def _dataset_version(state: AppState, project: Project, number: int) -> dict[str, Any]:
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
    try:
        return DatasetStore(state.store.dir(project.id)).get(number)
    except DatasetNotFound:
        raise ApiError(
            404, "dataset_not_found", "This dataset version does not exist.", version=number
        ) from None


def _checked(state: AppState, project: Project, config: RunConfig, licences: bool = True) -> RunConfig:
    """Validate against the catalogue and the dataset version; fill in its fingerprint.

    Args:
        state: The shared state of the application.
        project: The project.
        config: The configuration to check.
        licences: whether the licences of the models must have been accepted (the plan of a run reports
            them apart).

    Returns:
        The configuration, validated and with the dataset fingerprint.

    Raises:
        ApiError: the dataset or the configuration is not right.
    """
    version = _dataset_version(state, project, config.dataset)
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
    if needed and licences:  # every model of a grid needs its licence accepted (#730)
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


def _device(state: AppState, choice: Any) -> str:
    """The device a run asks for, checked against this computer.

    Args:
        state: The shared state of the application.
        choice: The requested device (``None`` means ``auto``).

    Returns:
        The device choice to store.
    """
    try:
        return devices.check_here(choice, state.settings.workspace)
    except devices.DeviceError as error:
        raise bad_request(error) from None


def _create(state: AppState, project: Project, config: RunConfig, device: str = "auto") -> dict[str, Any]:
    """Store a validated configuration as a queued run and hand it to the runner.

    Args:
        state: The shared state of the application.
        project: The project.
        config: The validated configuration.
        device: The checked device choice of the run.

    Returns:
        The new run, queued.

    Raises:
        ApiError: the configuration is not right, or the training environment would be in a folder too long
            for Windows (``path_too_long``).
    """
    store = run_store(state, project.id)
    checked = _checked(state, project, config)
    try:
        TrainingEnvironment(
            state.settings.workspace
        ).check_path()  # a folder Windows would refuse: no run to fail
    except TrainingEnvError as error:
        raise ApiError(400, error.code, str(error), **error.params) from None
    run = store.create(checked, device)
    start_run(state, project.id, run["number"])
    return run_summary(store, store.get(run["number"]))


@router.get("/projects/{project_id}/runs")
def list_runs(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Every run of the project, newest first, with its model number and whether it still has its weights.

    The weights move to the model when a run is saved, and go with it when the model is deleted.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{runs}``, newest first; each run has ``model_number`` (``None`` if not saved) and ``has_weights``.
    """
    store = run_store(state, project_id)
    saved = {m["run"]: m["number"] for m in ModelStore(state.store.dir(project_id)).list()}
    return {
        "runs": [
            {
                **run_summary(store, r),
                "model_number": saved.get(r["number"]),
                "has_weights": (store.path(r["number"]) / WEIGHTS).exists(),
            }
            for r in store.list()
        ]
    }


def _csv_response(content: bytes, filename: str) -> Response:
    """A CSV file to download.

    Args:
        content: the file content.
        filename: the name offered to the browser.

    Returns:
        The response, as an attachment.
    """
    return Response(
        content, media_type=CSV_TYPE, headers={"Content-Disposition": f'attachment; filename="{filename}"'}
    )


def _language(request: Request, lang: str | None) -> str:
    """The language of an export: ``?lang=``, the interface cookie, the browser, then English.

    Args:
        request: The request.
        lang: The ``lang`` query parameter.

    Returns:
        ``pt`` or ``en``.
    """
    return pick_language(lang, request.cookies.get(LANG_COOKIE), request.headers.get("accept-language"))


@router.get("/projects/{project_id}/runs.csv")
def export_runs(
    project_id: int, request: Request, lang: str | None = None, state: AppState = STATE
) -> Response:
    """The table of runs as CSV.

    Columns: name, tags, note, status, times, duration, main configuration, data version, final metric of
    the validation and test parts, and device.

    Args:
        project_id: Id of the project.
        request: The request (its cookie and headers choose the language when ``lang`` is absent).
        lang: ``pt`` (``;`` and decimal comma) or ``en`` (``,`` and decimal point).
        state: The shared state of the application.

    Returns:
        The CSV file (UTF-8 with a byte order mark), newest run first.
    """
    store = run_store(state, project_id)
    rows = [run_row(run_summary(store, r), store.results(r["number"])) for r in store.list()]
    return _csv_response(runs_csv(rows, _language(request, lang)), f"runs-{project_id}.csv")


@router.get("/projects/{project_id}/runs/{number}/metrics.csv")
def export_metrics(
    project_id: int,
    number: int,
    request: Request,
    child: str | None = None,
    lang: str | None = None,
    state: AppState = STATE,
) -> Response:
    """The ``metrics.jsonl`` of a run (or of a child of a grid or all-folds run) as CSV, one row per epoch.

    Args:
        project_id: Id of the project.
        number: Number of the run.
        request: The request (its cookie and headers choose the language when ``lang`` is absent).
        child: Id of the child training, for a grid or all-folds run.
        lang: ``pt`` or ``en``.
        state: The shared state of the application.

    Returns:
        The CSV file; only its byte order mark when training has not written an epoch yet.
    """
    store = run_store(state, project_id)
    try:
        lines = store.metrics(number, child)
    except RunNotFound:
        raise ApiError(404, "run_not_found", "This run does not exist.") from None
    name = f"run-{number}" + (f"-{child}" if child else "") + "-metrics.csv"
    return _csv_response(metrics_csv(lines, _language(request, lang)), name)


@router.post("/projects/{project_id}/runs")
def create_run(project_id: int, body: dict[str, Any], state: AppState = STATE) -> dict[str, Any]:
    """Validate a configuration and store the run as queued.

    Args:
        project_id: Id of the project.
        body: The run configuration, plus ``device`` (``auto`` when absent: not part of the configuration).
        state: The shared state of the application.

    Returns:
        The new run, queued.
    """
    project = state.project(project_id)
    options = dict(body)
    choice = options.pop("device", None)
    try:
        config = RunConfig.from_dict(options)
    except ConfigError as error:
        dataset = options.get("dataset")
        if error.code == "config_choose" and isinstance(dataset, int) and not isinstance(dataset, bool):
            _dataset_version(
                state, project, dataset
            )  # a version that does not exist is said before the model
        raise bad_request(error) from None
    return _create(state, project, config, _device(state, choice))


@router.post("/projects/{project_id}/training/plan")
def plan_run(project_id: int, body: dict[str, Any], state: AppState = STATE) -> dict[str, Any]:
    """What a selection of the new-run dialog would make, without creating anything (#730).

    Args:
        project_id: Id of the project.
        body: the same body as creating a run (``device`` is ignored).
        state: The shared state of the application.

    Returns:
        ``{count, combinations, folds, factors, max, warn_at, level, valid, error, licences, download_mb,
        epochs, estimate, double_compensation, drawn, review}`` (docs/TRAINING.md, *Before a run starts*);
        ``drawn`` lists the combinations of a random search (#968); ``review`` is the last step of the dialog
        (#957, see :func:`activelabel.training.runs.review.review`). ``count`` and ``factors`` are read from
        the selection even when it is not valid; ``error`` is ``{code, message, params}`` of the first
        problem, the one creating the run would answer; ``download_mb``, ``epochs``, ``estimate`` and
        ``review`` are ``None`` while the selection is not valid (``licence_not_accepted`` aside).
    """
    project = state.project(project_id)
    options = {k: v for k, v in body.items() if k != "device"}
    version = _plan_version(state, project_id, options.get("dataset"))
    folds = len((version or {}).get("folds") or [])
    found = plan.factors(options, folds)
    count = math.prod(f["count"] for f in found)
    fold_count = next((f["count"] for f in found if f["name"] == "fold"), 1)
    answer: dict[str, Any] = {
        "count": count,
        "combinations": count // fold_count,
        "folds": fold_count,
        "factors": found,
        "max": MAX_GRID,
        "warn_at": WARN_GRID,
        "level": plan.level(count),
        "error": None,
        "licences": [],
        "download_mb": None,
        "epochs": None,
        "estimate": None,
        "double_compensation": 0,
        "drawn": None,
        "review": None,
    }
    needed = _plan_licences(options)
    licence_store = LicenceStore(state.settings.workspace)
    answer["licences"] = [
        {"id": lc.id, "name": lc.name, "accepted": licence_store.is_accepted(lc.id)} for lc in needed
    ]
    try:
        checked = _checked(state, project, RunConfig.from_dict(options), licences=False)
    except ConfigError as error:
        answer["error"] = {"code": error.code, "message": message_of(error), "params": error.params}
    except ApiError as error:
        answer["error"] = {"code": error.code, "message": str(error.detail), "params": error.params}
    else:
        children = checked.children(folds)
        answer["download_mb"] = plan.download_mb(checked)
        answer["epochs"] = sum(int(c.effective_params()["epochs"]) for c in children)
        answer["double_compensation"] = double_compensations(children)
        answer["drawn"] = plan.drawn(checked)
        answer["estimate"] = plan.estimate(plan.History(state.store.dir(project_id)), children, version or {})
        answer["review"] = review.review(checked, folds, version or {}, needed)
        try:
            licence_store.require(needed)
        except LicenceNotAccepted as error:
            answer["error"] = {"code": error.code, "message": message_of(error), "params": error.params}
    answer["valid"] = answer["error"] is None
    return answer


def _plan_version(state: AppState, project_id: int, dataset: Any) -> dict[str, Any] | None:
    """The stored dataset version a selection names, for its folds and images.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        dataset: the ``dataset`` of the selection.

    Returns:
        The version, or ``None`` when the selection names none that exists.
    """
    if isinstance(dataset, bool) or not isinstance(dataset, int):
        return None
    try:
        return DatasetStore(state.store.dir(project_id)).read(dataset)
    except (DatasetNotFound, KeyError):
        return None


def _plan_licences(options: dict[str, Any]) -> list[Licence]:
    """The licences the models of a selection need.

    Args:
        options: the selection (``models``, else ``model``).

    Returns:
        Each licence once (unknown model ids are left out).
    """
    models = options.get("models")
    ids: list[Any] = models if isinstance(models, list) else [options.get("model")]
    found: dict[str, Licence] = {}
    for model_id in ids:
        spec = get_model(model_id) if isinstance(model_id, str) else None
        licence = licence_of_model(spec) if spec else None
        if licence is not None:
            found[licence.id] = licence
    return list(found.values())
