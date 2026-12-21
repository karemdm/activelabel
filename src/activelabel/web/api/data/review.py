"""HTTP API of the review of pre-annotations inside ActiveLabel (see ``annotations.review``)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from activelabel.annotations import review
from activelabel.core.errors import CodedError
from activelabel.labels.model import is_preannotation, load_annotations_readonly
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import bad_request
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
PAGE = 500  # images of the review queue per call by default
MAX_PAGE = 1000  # the most images one call returns


class AcceptBody(BaseModel):
    """Body of POST ``/projects/{id}/review/accept``.

    Attributes:
        min_score: the lowest score accepted (0 to 1).
        task: only the images of this task.
        job: with ``task``: only this job.
        round: only the images of this round of active learning.
        model: only the pre-annotations of this model.
        label: only this class.
    """

    min_score: float = Field(ge=0, le=1)
    task: int | None = None
    job: int | None = None
    round: int | None = None
    model: str | None = None
    label: str | None = None


def _scope(task: int | None, job: int | None, round: int | None = None) -> dict[str, Any]:
    """The image-list filter of a task and job, or of a round.

    Args:
        task: the task or None.
        job: the job or None.
        round: the round of active learning or None.

    Returns:
        The filter for :func:`filtered_ids`.
    """
    return {k: v for k, v in (("task", task), ("job", job), ("round", round)) if v is not None}


@router.get("/projects/{project_id}/review")
def get_review(
    project_id: int,
    task: int | None = None,
    job: int | None = None,
    round: int | None = None,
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
        offset: The images of the queue to skip.
        limit: The most images returned.
        state: The shared state of the application.

    Returns:
        ``{items, total, offset, models, scores, classes, task}``: ``items`` are ``{id, name, width, height,
        pending}`` in the order of the scope (``pending``: the predictions that wait), ``total`` the images of
        the whole queue, ``models`` the models that made their predictions and ``scores`` the
        :func:`activelabel.annotations.review.score_summary` of the whole queue (both empty after the first
        page), ``classes`` those of the project, ``task`` the project type.
    """
    project = state.project(project_id)
    ids = filtered_ids(state, project_id, _scope(task, job, round))
    found = load_annotations_readonly(state.store.dir(project_id))
    images = found.images if found else {}
    records = {r.id: r for r in state.manifest(project_id).all_readonly()}
    queue = []
    for image_id in ids:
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
    ids = filtered_ids(state, project_id, _scope(body.task, body.job, body.round))
    state.busy(project_id)
    try:
        result = review.accept_above(state.store, project_id, ids, body.min_score, body.model, body.label)
    except CodedError as exc:
        raise bad_request(exc) from None
    return {
        "images": result.images,
        "labels": result.labels,
        "skipped": result.skipped,
        "backup": result.backup,
    }
