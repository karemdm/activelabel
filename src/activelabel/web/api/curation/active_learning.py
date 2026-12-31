"""HTTP API of active learning: next images to annotate, rounds, review order (docs/ACTIVE_LEARNING.md)."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query
from pydantic import Field

from activelabel.active_learning import diversity, rounds, suggest, uncertainty
from activelabel.core.constants import ACTIVE
from activelabel.core.errors import CodedError
from activelabel.training.catalog.types import lower_is_better
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.web.core.api_common import QUERY_ONLY_KNOWN, STATE, Body, OffsetQuery
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")
ROUNDS_SHOWN = 50  # rounds returned by default, newest first
MAX_ROUNDS = 500  # the most rounds one call returns


class SuggestBody(Body):
    """Body of POST /projects/{id}/active-learning/suggest.

    Attributes:
        run: The pre-annotation run whose uncertainty ranks the images; None for diversity only.
        strategy: The uncertainty strategy (one of the run's kind; the default of the kind when empty).
        diversity: ``typical``, ``kcenter``, ``clusters`` or ``none``; empty: the best one the map allows
            (see :func:`activelabel.active_learning.suggest.default_method`).
        count: How many images to suggest.
        empty_share: Fraction of the batch for images where a detection run saw no object (0..1).
    """

    run: int | None = None
    strategy: str = ""
    diversity: str = ""
    count: int = suggest.DEFAULT_COUNT
    empty_share: float = 0.0


class RoundBody(Body):
    """Body of POST /projects/{id}/active-learning/rounds: the images chosen and how.

    Attributes:
        images: The image ids of the batch, in its order.
        reasons: Why each image is useful, in the order of ``images`` (``reason`` of the suggestion, #4075).
        run: The pre-annotation run that ranked them (None: diversity only).
        strategy: The uncertainty strategy used (empty without a run).
        diversity: The diversity method used.
        empty_share: The share of the batch reserved for images without detections (0: none).
    """

    images: list[str]
    reasons: list[Literal["unsure", "looks_new", "variety"] | None] | None = None
    run: int | None = None
    strategy: str = ""
    diversity: str = "none"
    empty_share: float = Field(0.0, ge=0, le=1)


def _run_kinds(runs: list[dict[str, Any]]) -> dict[int, str]:
    """The kind of model of each run.

    Args:
        runs: The runs of :func:`activelabel.active_learning.suggest.runs`.

    Returns:
        Run number -> kind.
    """
    return {int(r["number"]): str(r["kind"]) for r in runs}


@router.get("/projects/{project_id}/active-learning", dependencies=[QUERY_ONLY_KNOWN])
def overview(
    project_id: int,
    limit: int = Query(ROUNDS_SHOWN, ge=1, le=MAX_ROUNDS),
    offset: OffsetQuery = 0,
    state: AppState = STATE,
) -> dict[str, Any]:
    """What the next round can use, and a page of the rounds so far.

    Args:
        project_id: Id of the project.
        limit: The most rounds returned (#3688), newest first (default 50).
        offset: How many of the newest rounds to skip.
        state: The shared state of the application.

    Returns:
        ``pool`` (images still to annotate), ``annotated``, ``runs`` (finished pre-annotation runs with
        confidences, newest first), ``embeddings`` (whether the similarity map has embeddings), ``clusters``
        (whether it has clusters, which ``typical`` needs), ``methods`` (the diversity methods),
        ``default_count``, ``max_count``, ``review`` (images waiting for review) and
        ``rounds`` (the page asked for, newest first, see :func:`activelabel.active_learning.rounds.progress`;
        each with ``lower_is_better`` of its metric) and ``rounds_total`` (every round).
    """
    state.project(project_id)  # 404 for an unknown project
    project_dir = state.store.dir(project_id)
    todo, done = suggest.pool(project_dir)
    models = ModelStore(project_dir).list()
    shown = rounds.progress(rounds.RoundStore(project_dir).list(), done, models)
    total = len(shown)
    shown = shown[offset : offset + limit]
    for entry in shown:
        entry["lower_is_better"] = lower_is_better(str(entry.get("metric") or ""))
    return {
        "pool": len(todo),
        "annotated": len(done),
        "runs": suggest.runs(project_dir, todo),
        "embeddings": suggest.embeddings(project_dir) is not None,
        "clusters": suggest.map_groups(project_dir) is not None,
        "methods": list(diversity.METHODS),
        "default_count": suggest.DEFAULT_COUNT,
        "max_count": suggest.MAX_COUNT,
        "review": len(suggest.review_order(project_dir)),
        "rounds": shown,
        "rounds_total": total,
    }


@router.post("/projects/{project_id}/active-learning/suggest")
def suggest_images(project_id: int, body: SuggestBody, state: AppState = STATE) -> dict[str, Any]:
    """The next images to annotate, the most uncertain first and spread over the similarity map.

    Args:
        project_id: Id of the project.
        body: The run, strategy, diversity and how many images.
        state: The shared state of the application.

    Returns:
        ``{items: [{id, name, uncertainty}], pool, candidates, kind, strategy, empty_share, empty}`` (see
        :func:`activelabel.active_learning.suggest.suggest`); ``strategy`` is the one used.

    Raises:
        ApiError: 404 ``al_run_not_found``, 409 ``similarity_map_needed``, 400 for a choice that does not fit.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    strategy = body.strategy
    if body.run is not None and not strategy:  # the default strategy of the run's kind
        kinds = _run_kinds(suggest.runs(project_dir, suggest.pool(project_dir)[0]))
        strategy = next(iter(uncertainty.strategies(kinds.get(body.run, ""))), "")
    method = body.diversity or suggest.default_method(project_dir, body.run)
    try:
        result = suggest.suggest(
            project_dir, body.run, strategy, method, body.count, empty_share=body.empty_share
        )
    except CodedError as error:
        raise bad_request(error) from None
    names = {r.id: r.name for r in state.manifest(project_id).all_readonly()}
    for item in result["items"]:
        item["name"] = names.get(item["id"], item["id"])
    return {**result, "strategy": strategy if body.run is not None else ""}


@router.post("/projects/{project_id}/active-learning/rounds")
def start_round(project_id: int, body: RoundBody, state: AppState = STATE) -> dict[str, Any]:
    """Keep a batch as a new round (the newest round is given back when it has the same images).

    The round records the model of the run and its metric now, so the rounds show the model improving.

    Args:
        project_id: Id of the project.
        body: The images and how they were chosen.
        state: The shared state of the application.

    Returns:
        ``{round, new}``: the round (with its images) and whether it was created now.

    Raises:
        ApiError: 400 ``al_images_invalid`` (no image, or one that is not an active image of the project),
            404 ``al_run_not_found`` (unknown run), 400 ``al_strategy_invalid`` or
            ``al_diversity_invalid`` for a choice the suggestion would refuse, 422 for an empty share outside
            0..1.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    records = {r.id: r for r in state.manifest(project_id).all_readonly()}
    images = list(dict.fromkeys(body.images))
    said = dict(zip(body.images, body.reasons, strict=False)) if body.reasons else {}
    if not images or len(images) > suggest.MAX_COUNT:
        raise ApiError(400, "al_images_invalid", "Give the images of the batch.", most=suggest.MAX_COUNT)
    if any(i not in records or records[i].status != ACTIVE for i in images):
        raise ApiError(400, "al_images_invalid", "Only active images of this project can be chosen.")
    run = None
    if body.run is not None:
        run = next((r for r in suggest.runs(project_dir, images) if r["number"] == body.run), None)
        if run is None:
            raise ApiError(
                404, "al_run_not_found", "This pre-annotation run has no confidences.", run=body.run
            )
    strategy = body.strategy if run is not None else ""  # empty without a run
    if body.diversity not in diversity.METHODS:
        raise ApiError(
            400,
            "al_diversity_invalid",
            f"The diversity must be one of: {', '.join(diversity.METHODS)}.",
            methods=list(diversity.METHODS),
        )
    if run is not None and strategy and strategy not in uncertainty.strategies(str(run["kind"])):
        allowed = list(uncertainty.strategies(str(run["kind"])))
        raise ApiError(
            400, "al_strategy_invalid", f"Choose one of: {', '.join(allowed) or 'none'}.", strategies=allowed
        )
    fields: dict[str, Any] = {"run": body.run, "strategy": strategy, "diversity": body.diversity}
    if body.empty_share > 0:  # rounds without it stay as before
        fields["empty_share"] = body.empty_share
    if said:  # the reasons of the "Most useful first" order of the annotator (#4075)
        fields["reasons"] = [said.get(i) for i in images]
    if run is not None:
        fields.update(model=run["model"], model_label=run["model_label"], metric="", value=None)
        try:
            card = ModelStore(project_dir).get(int(run["model"]))
            fields.update(metric=card.get("metric") or "", value=card.get("value"))
        except (ModelNotFound, TypeError, ValueError):
            pass  # the model was deleted since: the round keeps its name only
    entry, new = rounds.RoundStore(project_dir).create(images, **fields)
    return {"round": entry, "new": new}


@router.get("/projects/{project_id}/active-learning/rounds/{number}")
def get_round(project_id: int, number: int, state: AppState = STATE) -> dict[str, Any]:
    """One round with its images (to open them again).

    Args:
        project_id: Id of the project.
        number: Number of the round.
        state: The shared state of the application.

    Returns:
        The round as stored.

    Raises:
        ApiError: 404 ``al_round_not_found``.
    """
    state.project(project_id)
    found = next(
        (r for r in rounds.RoundStore(state.store.dir(project_id)).list() if r["number"] == number), None
    )
    if found is None:
        raise ApiError(404, "al_round_not_found", "This round does not exist.", number=number)
    return found


@router.get("/projects/{project_id}/active-learning/useful")
def useful(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The "Most useful first" order of the annotator: the newest round, its images still to annotate (#4075).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{round, items: [{id, reason}]}`` (see :func:`activelabel.active_learning.rounds.useful_order`).
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    todo, _ = suggest.pool(project_dir)
    return rounds.useful_order(rounds.RoundStore(project_dir).list(), todo)


@router.get("/projects/{project_id}/active-learning/review")
def review(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The images waiting for review of their pre-annotations, the least confident first.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{items: [{id, confidence}]}`` (see :func:`activelabel.active_learning.suggest.review_order`).
    """
    state.project(project_id)
    return {"items": suggest.review_order(state.store.dir(project_id))}
