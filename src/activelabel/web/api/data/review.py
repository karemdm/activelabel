"""HTTP API of the review of pre-annotations inside ActiveLabel (see ``annotations.review``)."""

from __future__ import annotations

from contextlib import nullcontext
from typing import Any

from fastapi import APIRouter, Query
from pydantic import Field

from activelabel.annotations import review
from activelabel.core.errors import CodedError
from activelabel.labels.model import is_preannotation, load_annotations_readonly
from activelabel.preannotate import options as preannotate_options
from activelabel.training.catalog.registry import get_model
from activelabel.training.models.store import ModelStore
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import bad_request
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
PAGE = 500  # images of the review queue per call by default
MAX_PAGE = 1000  # the most images one call returns


class AcceptBody(Body):
    """Body of POST ``/projects/{id}/review/accept``.

    Attributes:
        min_score: the lowest score accepted (0 to 1).
        task: only the images of this task.
        job: with ``task``: only this job.
        round: only the images of this round of active learning.
        ids: only these images (comma-separated, the images chosen in the gallery).
        model: only the pre-annotations of this model.
        label: only this class.
        dry_run: only count what would be accepted, change nothing.
    """

    min_score: float = Field(ge=0, le=1)
    task: int | None = None
    job: int | None = None
    round: int | None = None
    ids: str = ""
    model: str | None = None
    label: str | None = None
    dry_run: bool = False


class RejectBody(Body):
    """Body of POST ``/projects/{id}/review/reject``.

    Attributes:
        max_score: the pre-annotations with a score under this one are removed (0 to 1).
        task: only the images of this task.
        job: with ``task``: only this job.
        round: only the images of this round of active learning.
        ids: only these images (comma-separated, the images chosen in the gallery).
        model: only the pre-annotations of this model.
        label: only this class.
        dry_run: only count what would be removed, change nothing.
    """

    max_score: float = Field(ge=0, le=1)
    task: int | None = None
    job: int | None = None
    round: int | None = None
    ids: str = ""
    model: str | None = None
    label: str | None = None
    dry_run: bool = False


def _scope(task: int | None, job: int | None, round: int | None = None, ids: str = "") -> dict[str, Any]:
    """The image-list filter of a task and job, of a round, or of the images chosen.

    Args:
        task: the task or None.
        job: the job or None.
        round: the round of active learning or None.
        ids: comma-separated image ids, or "" for no such filter.

    Returns:
        The filter for :func:`filtered_ids`.
    """
    wanted = {k: v for k, v in (("task", task), ("job", job), ("round", round)) if v is not None}
    return {**wanted, "ids": ids} if ids else wanted


def _suggested(state: AppState, project_id: int, models: list[str]) -> dict[str, float]:
    """The confidence the validation of each saved model suggested.

    Args:
        state: the shared state of the application.
        project_id: id of the project.
        models: the names of the models of the queue (``m3``).

    Returns:
        ``{model: confidence}`` for the models of the queue whose card has a suggestion.
    """
    out: dict[str, float] = {}
    for card in ModelStore(state.store.dir(project_id)).list():
        name = f"m{card['number']}"
        value = preannotate_options.suggested_confidence(card)
        if name in models and value is not None:
            out[name] = value
    return out


def _origins(state: AppState, project_id: int, models: list[str]) -> dict[str, dict[str, Any]]:
    """Where the predictions of each model of the queue come from (#1674): its network and dataset version.

    Args:
        state: the shared state of the application.
        project_id: id of the project.
        models: the names of the models of the queue (``m3``).

    Returns:
        ``{model: {number, arch, version, metric, value}}`` for the saved models of the queue (``arch``:
        the name of its network as the model lists show it; ``version``: the dataset version it was trained
        on, None when the card does not say; ``metric`` and ``value``: the test result of the card, None
        when it has none); a model that was deleted is left out.
    """
    out: dict[str, dict[str, Any]] = {}
    for card in ModelStore(state.store.dir(project_id)).list():
        name = f"m{card['number']}"
        if name in models:
            version = card.get("dataset")
            spec = get_model(str(card.get("model") or ""))
            out[name] = {
                "number": card["number"],
                "arch": str(card.get("label") or (spec.display_name if spec else card.get("model") or "")),
                "version": version if isinstance(version, int) else None,
                "metric": card.get("metric") or None,
                "value": card.get("value") if isinstance(card.get("value"), (int, float)) else None,
            }
    return out


@router.get("/projects/{project_id}/review")
def get_review(
    project_id: int,
    task: int | None = None,
    job: int | None = None,
    round: int | None = None,
    ids: str = "",
    offset: int = Query(0, ge=0),
    limit: int = Query(PAGE, ge=1, le=MAX_PAGE),
    state: AppState = STATE,
) -> dict[str, Any]:
    """One page of the active images of a scope that still have pre-annotations, and the counts of them all.

    The predictions of an image are read with its labels when it is shown (#1810: in a big project the
    whole queue with every prediction was megabytes).

    Args:
        project_id: Id of the project.
        task: Only the images of this task.
        job: With ``task``: only this job.
        round: Only the images of this round of active learning.
        ids: Only these images (comma-separated): the images chosen in the gallery.
        offset: The images of the queue to skip.
        limit: The most images returned.
        state: The shared state of the application.

    Returns:
        ``{items, total, offset, models, origins, suggested, scores, classes, task}``: ``items`` are ``{id,
        name, width, height, pending}`` in the order of the scope (``pending``: the predictions that
        wait), ``total`` the images of the whole queue, ``models`` the models that made their
        predictions and ``scores`` the :func:`activelabel.annotations.review.score_summary` of the
        whole queue (both empty after the first page), ``suggested`` the confidence each of those
        models got in its validation (#1807: where the threshold of the screen starts; a model
        without one is left out), ``origins`` the network and dataset version of each of those
        models (:func:`_origins`), ``classes`` those of the project, ``task`` the project type.
    """
    project = state.project(project_id)
    scoped = filtered_ids(state, project_id, _scope(task, job, round, ids))
    found = load_annotations_readonly(state.store.dir(project_id))
    images = found.images if found else {}
    records = {r.id: r for r in state.manifest(project_id).all_readonly()}
    queue = []
    for image_id in scoped:
        item = review.queue_item(image_id, images.get(image_id, []))
        if item and image_id in records:
            queue.append(item)
    waiting = [item["id"] for item in queue] if offset == 0 else []  # the counts come with the first page
    scores = review.score_summary(images, waiting)
    models = sorted({lb.model for i in waiting for lb in images[i] if is_preannotation(lb) and lb.model})
    page = []
    for item in queue[offset : offset + limit]:
        record = records[item["id"]]
        page.append({**item, "name": record.name, "width": record.width, "height": record.height})
    return {
        "items": page,
        "total": len(queue),
        "offset": offset,
        "models": models,
        "origins": _origins(state, project_id, models),
        "suggested": _suggested(state, project_id, models),
        "scores": scores,
        "classes": list(project.classes),
        "task": project.task.value,
    }


@router.post("/projects/{project_id}/review/accept")
def post_accept(project_id: int, body: AcceptBody, state: AppState = STATE) -> dict[str, Any]:
    """Accept every pre-annotation of a scope with a score of at least ``min_score``.

    Args:
        project_id: Id of the project.
        body: The lowest score and the scope (task, job, model, class).
        state: The shared state of the application.

    Returns:
        ``{images, labels, skipped, backup}``: images written, pre-annotations accepted, the images left
        alone with their reason and the safety copy made.

    Raises:
        ApiError: 400 for a refusal of :func:`activelabel.annotations.review.accept_above`.
    """
    state.project(project_id)
    ids = filtered_ids(state, project_id, _scope(body.task, body.job, body.round, body.ids))
    try:
        with nullcontext() if body.dry_run else state.idle(project_id):
            result = review.accept_above(
                state.store, project_id, ids, body.min_score, body.model, body.label, body.dry_run
            )
    except CodedError as exc:
        raise bad_request(exc) from None
    return _answer(result)


@router.post("/projects/{project_id}/review/reject")
def post_reject(project_id: int, body: RejectBody, state: AppState = STATE) -> dict[str, Any]:
    """Remove every pre-annotation of a scope with a score under ``max_score`` (#1807).

    Args:
        project_id: Id of the project.
        body: The score and the scope (task, job, model, class).
        state: The shared state of the application.

    Returns:
        ``{images, labels, skipped, backup}``: images written, pre-annotations removed, the images left
        alone with their reason and the safety copy made.

    Raises:
        ApiError: 400 for a refusal of :func:`activelabel.annotations.review.reject_below`.
    """
    state.project(project_id)
    ids = filtered_ids(state, project_id, _scope(body.task, body.job, body.round, body.ids))
    try:
        with nullcontext() if body.dry_run else state.idle(project_id):
            result = review.reject_below(
                state.store, project_id, ids, body.max_score, body.model, body.label, body.dry_run
            )
    except CodedError as exc:
        raise bad_request(exc) from None
    return _answer(result)


def _answer(result: review.AcceptResult) -> dict[str, Any]:
    """The body of the answer of a batch accept or reject.

    Args:
        result: what the batch did.

    Returns:
        ``{images, labels, skipped, backup}``.
    """
    return {
        "images": result.images,
        "labels": result.labels,
        "skipped": result.skipped,
        "backup": result.backup,
    }
