"""HTTP API of the training runs: the list, creation, plan and CSV exports (see docs/TRAINING.md)."""

from __future__ import annotations

import math
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import Response

from activelabel.core.errors import NotFoundError
from activelabel.core.textcheck import message_of
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.i18n import pick_language
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.licences import (
    Licence,
    LicenceNotAccepted,
    LicenceStore,
    licence_of_model,
)
from activelabel.training.models.store import WEIGHTS, ModelStore
from activelabel.training.runs import plan, review
from activelabel.training.runs.config import (
    MAX_GRID,
    WARN_GRID,
    ConfigError,
    RunConfig,
    double_compensations,
)
from activelabel.training.runs.csv import metrics_csv, run_row, runs_csv
from activelabel.training.runs.listing import MAX_PAGE, RunQuery, page_of, slim, summary
from activelabel.training.runs.store import RunNotFound
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.pages import LANG_COOKIE
from activelabel.web.core.state import AppState, get_state
from activelabel.web.core.training_runs import (
    check_device,
    checked_config,
    dataset_version,
    queue_run,
    run_store,
    run_summary,
    with_queue_place,
)

CSV_TYPE = "text/csv; charset=utf-8"

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


def _listed(state: AppState, project_id: int, numbers: list[int] | None = None) -> list[dict[str, Any]]:
    """The runs as the list gives them: each with its model number and whether it still has its weights.

    The weights move to the model when a run is saved, and go with it when the model is deleted.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        numbers: Only these runs (the unknown ones are left out); every run when ``None``.

    Returns:
        The runs, newest first; each has ``model_number`` (``None`` if not saved) and ``has_weights``; an
        ended run comes without the fields only its details show (``listing.DETAIL_FIELDS``).
    """
    store = run_store(state, project_id)
    saved = {m["run"]: m["number"] for m in ModelStore(state.store.dir(project_id)).list()}
    places = state.runner.queue_positions(project_id)
    if numbers is None:
        runs = store.list()
    else:
        runs = []
        for n in sorted(set(numbers), reverse=True):
            try:
                runs.append(store.get(n))
            except RunNotFound:
                continue
    return [
        slim(
            {
                **run_summary(store, with_queue_place(r, places)),
                "model_number": saved.get(r["number"]),
                "has_weights": (store.path(r["number"]) / WEIGHTS).exists(),
            }
        )
        for r in runs
    ]


def _metric_of(run: dict[str, Any]) -> str:
    """The metric a run is selected by: the one it was set up with, else the default of its model.

    Args:
        run: The run, as the list gives it.

    Returns:
        The metric, empty when unknown (a damaged configuration, a model that left the catalogue).
    """
    if run.get("metric"):
        return str(run["metric"])
    spec = get_model(str(run.get("model") or ""))
    return spec.default_metric() if spec is not None else ""


@router.get("/projects/{project_id}/runs", dependencies=[QUERY_ONLY_KNOWN])
def list_runs(  # noqa: PLR0913 - the filters of the list are query parameters
    project_id: int,
    q: str = "",
    status: Literal["", "active", "queued", "running", "done", "failed", "cancelled"] = "",
    tag: Annotated[list[str] | None, Query()] = None,
    sort: Literal[
        "number", "name", "status", "model", "best", "duration", "note", "version", "created"
    ] = "number",
    desc: bool = True,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int | None, Query(ge=1, le=MAX_PAGE)] = None,
    numbers: Annotated[str | None, Query(pattern=r"^\d+(,\d+)*$")] = None,
    state: AppState = STATE,
) -> dict[str, Any]:
    """The runs of the project, a page at a time, with a summary of all of them (#1775).

    Without ``limit`` every run that passes the filter is listed. With ``numbers`` only those runs are read
    (the screen follows its active runs that way) and there is no summary, only ``total`` (how many runs the
    project has: when it changes, runs were created or deleted elsewhere and the whole list is read).

    Args:
        project_id: Id of the project.
        q: Words that must all be in the number (``#12``), name, note or tags of a run.
        status: ``active``, ``queued``, ``running``, ``done``, ``failed`` or ``cancelled``; empty for all.
        tag: Tags a run must all have.
        sort: The column to sort by (``number``, ``name``, ``status``, ``model``, ``best``, ``duration``,
            ``note``, ``version``, ``created``).
        desc: Largest first.
        offset: Runs left out before the page.
        limit: Runs in the page (at most 200).
        numbers: Comma-separated run numbers to read, alone.
        state: The shared state of the application.

    Returns:
        ``{runs}`` (each with ``model_number`` and ``has_weights``) and, with ``numbers``, ``total``; without
        ``numbers``: ``matched``
        (the runs that pass the filter), ``offset`` and the summary of every run (``total``, ``counts``,
        ``active``, ``tags``, ``best``, ``lead``, ``time``, see ``listing.summary``).
    """
    if numbers is not None:
        return {
            "runs": _listed(state, project_id, [int(n) for n in numbers.split(",")]),
            "total": len(run_store(state, project_id).numbers()),
        }
    runs = _listed(state, project_id)
    query = RunQuery(
        text=q, status=status, tags=tuple(tag or ()), sort=sort, descending=desc, offset=offset, limit=limit
    )
    page, matched = page_of(runs, query, datetime.now(UTC))
    return {"runs": page, "matched": matched, "offset": offset, **summary(runs, _metric_of)}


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
def export_runs(  # noqa: PLR0913 - the filters of the list are query parameters
    project_id: int,
    request: Request,
    lang: str | None = None,
    q: str = "",
    status: Literal["", "active", "queued", "running", "done", "failed", "cancelled"] = "",
    tag: Annotated[list[str] | None, Query()] = None,
    sort: Literal[
        "number", "name", "status", "model", "best", "duration", "note", "version", "created"
    ] = "number",
    desc: bool = True,
    state: AppState = STATE,
) -> Response:
    """The runs the table keeps, as CSV: the filter and the order of ``GET /runs``, every page.

    Columns: name, tags, note, status, times, duration, main configuration, data version, final metric of
    the validation and test parts, and device. Only the runs kept have their ``results.json`` read.

    Args:
        project_id: Id of the project.
        request: The request (its cookie and headers choose the language when ``lang`` is absent).
        lang: ``pt`` (``;`` and decimal comma) or ``en`` (``,`` and decimal point).
        q: Words that must all be in the number, name, note or tags of a run.
        status: The status filter of ``GET /runs``; empty for all.
        tag: Tags a run must all have.
        sort: The column to sort by, as in ``GET /runs``.
        desc: Largest first.
        state: The shared state of the application.

    Returns:
        The CSV file (UTF-8 with a byte order mark), in the order of the table.
    """
    store = run_store(state, project_id)
    query = RunQuery(text=q, status=status, tags=tuple(tag or ()), sort=sort, descending=desc)
    kept, _ = page_of(_listed(state, project_id), query, datetime.now(UTC))
    rows = [run_row(r, store.results(r["number"])) for r in kept]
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
    lines = store.metrics(number, child)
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
            dataset_version(state, project, dataset)  # a version that does not exist is said before the model
        raise bad_request(error) from None
    return queue_run(state, project, config, check_device(state, choice))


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
        checked = checked_config(state, project, RunConfig.from_dict(options), licences=False)
    except ConfigError as error:
        answer["error"] = {"code": error.code, "message": message_of(error), "params": error.params}
    except ApiError as error:
        answer["error"] = {"code": error.code, "message": str(error.detail), "params": error.params}
    except NotFoundError as error:
        answer["error"] = {"code": error.code, "message": message_of(error), "params": error.params}
    else:
        children = checked.children(folds)
        answer["download_mb"] = plan.download_mb(checked)
        answer["epochs"] = sum(int(c.effective_params()["epochs"]) for c in children)
        answer["double_compensation"] = double_compensations(children)
        answer["drawn"] = plan.drawn(checked)
        answer["estimate"] = plan.estimate(plan.History(state.store.dir(project_id)), children, version or {})
        pending = [lc for lc in needed if not licence_store.is_accepted(lc.id)]
        answer["review"] = review.review(checked, folds, version or {}, pending)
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
    except DatasetNotFound:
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
