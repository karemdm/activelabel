"""HTTP API of the review of pre-annotations inside ActiveLabel (see ``annotations.review``)."""

from __future__ import annotations

from bisect import bisect_right
from typing import Any

from fastapi import APIRouter, Query

from activelabel.annotations import review
from activelabel.labels.model import is_preannotation, load_annotations_readonly
from activelabel.preannotate import run as preannotate
from activelabel.training.catalog import public_models
from activelabel.training.catalog.registry import get_model
from activelabel.training.models.store import ModelStore
from activelabel.web.core.api_common import STATE, OffsetQuery
from activelabel.web.core.image_listing import filtered_ids
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
PAGE = 500  # images of the review queue per call by default
MAX_PAGE = 1000  # the most images one call returns
CURSOR = r"^(\d+:\d+:.+)?$"  # "<rank>:<place in the scope>:<image id>" of the last image read (#4371)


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


def _start(keys: list[tuple[int, int]], places: dict[str, int], after: str) -> int:
    """Where the page after a cursor starts in the queue (#4371).

    Args:
        keys: ``(rank, place in the scope)`` of each image of the queue, in the order of the queue.
        places: the place in the scope of each image of the scope, by id.
        after: the ``next`` of the page read before: ``<rank>:<place>:<id>``. The place of the image now
            counts (images added or taken away before it), the one written when it is no longer in the scope.

    Returns:
        The place in the queue of the first image after the cursor: the images answered since leave the
        queue without moving the rest, so none is skipped.
    """
    rank, place, image_id = after.split(":", 2)
    return bisect_right(keys, (int(rank), places.get(image_id, int(place))))


def _suggested(state: AppState, project_id: int, models: list[str]) -> dict[str, float]:
    """Where the threshold of the screen starts for each model of the queue (#3202).

    The confidence its newest pre-annotation used comes first: the review then starts with every suggestion
    that run wrote. A model with no run kept falls back to the confidence its validation suggested (#1807).

    Args:
        state: the shared state of the application.
        project_id: id of the project.
        models: the names of the models of the queue (``m3``).

    Returns:
        ``{model: confidence}`` for the models of the queue with a run or a suggestion.
    """
    project_dir = state.store.dir(project_id)
    out: dict[str, float] = {}
    runs = preannotate.PreannotationStore(project_dir).list()  # newest first: the newest run of a model wins
    for run in runs:
        name = f"m{run.get('model')}"
        used = run.get("threshold")
        if name in models and name not in out and isinstance(used, (int, float)) and 0 <= used <= 1:
            out[name] = float(used)
    for card in ModelStore(project_dir).list():
        name = f"m{card['number']}"
        value = public_models.suggested_confidence(card)
        if name in models and name not in out and value is not None:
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
        on, None when the card does not say; ``metric`` and ``value``: the validation result of the card, None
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
    offset: OffsetQuery = 0,
    after: str = Query("", pattern=CURSOR),
    limit: int = Query(PAGE, ge=1, le=MAX_PAGE),
    batch: bool = False,
    order: str = Query("default", pattern="^(default|uncertain)$"),
    state: AppState = STATE,
) -> dict[str, Any]:
    """One page of the active images of a scope that still have pre-annotations, and the counts of them all.

    The predictions of an image are read with its labels when it is shown (#1810: in a big project the
    whole queue with every prediction was megabytes). With ``batch`` the queue is of the images with labels
    accepted in a batch and not confirmed yet (#4174), and it has no models nor scores.

    Args:
        project_id: Id of the project.
        task: Only the images of this task.
        job: With ``task``: only this job.
        round: Only the images of this round of active learning.
        ids: Only these images (comma-separated): the images chosen in the gallery.
        offset: The images of the queue to skip.
        after: Instead of ``offset``, the ``next`` of the page read before: the page starts right after that
            image, so the images answered meanwhile skip none of the rest (#4371).
        limit: The most images returned.
        batch: The queue of the labels accepted in a batch instead of the one of the pre-annotations.
        order: ``default`` (the order of the scope) or ``uncertain``: the images with an Uncertain suggestion
            first, then Don't know, then Likely (:func:`activelabel.annotations.review.review_rank`, #4075);
            the queue of a batch keeps the order of the scope.
        state: The shared state of the application.

    Returns:
        ``{items, total, offset, models, origins, suggested, scores, classes, task}``: ``items`` are ``{id,
        name, width, height, pending}`` (plus ``video``, ``frame`` and ``time`` for a frame of a video, #4296)
        in the order of the scope (``pending``: the predictions that
        wait), ``total`` the images of the whole queue, ``models`` the models that made their
        predictions and ``scores`` the :func:`activelabel.annotations.review.score_summary` of the
        whole queue (both empty after the first page), ``suggested`` where the threshold of the
        screen starts for each of those models: the confidence of its newest pre-annotation, else the
        one its validation suggested (:func:`_suggested`; a model with neither is left out),
        ``origins`` the network and dataset version of each of those models (:func:`_origins`),
        ``classes`` those of the project, ``task`` the project type, ``batch`` the images of the scope with
        labels accepted in a batch (with the first page, else 0) and, in the queue of those,
        ``suggestions`` the images with pre-annotations waiting (else 0), ``next`` the cursor of the page
        after this one ("" with no image).
    """
    project = state.project(project_id)
    scoped = filtered_ids(state, project_id, _scope(task, job, round, ids))
    found = load_annotations_readonly(state.store.dir(project_id))
    images = found.images if found else {}
    records = {r.id: r for r in state.manifest(project_id).all_readonly()}
    first = offset == 0 and not after
    places = {image_id: place for place, image_id in enumerate(scoped)}
    ranked = order == "uncertain" and not batch
    queue, keys = [], []
    unchecked = suggested = 0
    item_of = review.batch_item if batch else review.queue_item
    for place, image_id in enumerate(scoped):
        if image_id not in records:
            continue
        item = item_of(image_id, images.get(image_id, []))
        if item:
            queue.append(item)
            keys.append((review.review_rank(images.get(image_id, [])) if ranked else 0, place))
        if first and review.batch_item(image_id, images.get(image_id, [])):
            unchecked += 1
        if first and batch and review.queue_item(image_id, images.get(image_id, [])):
            suggested += 1
    if ranked:  # a stable sort: the order of the scope inside a level
        pairs = sorted(zip(keys, queue, strict=True), key=lambda pair: pair[0])
        keys, queue = [key for key, _ in pairs], [item for _, item in pairs]
    start = _start(keys, places, after) if after else offset
    waiting = [item["id"] for item in queue] if first and not batch else []  # with the first page
    scores = review.score_summary(images, waiting)
    models = sorted({lb.model for i in waiting for lb in images[i] if is_preannotation(lb) and lb.model})
    page = []
    for item in queue[start : start + limit]:
        record = records[item["id"]]
        entry = {**item, "name": record.name, "width": record.width, "height": record.height}
        if record.video:  # a frame of a video: the frame ruler of the review places it (#4296)
            entry = {**entry, "video": record.video, "frame": record.frame, "time": record.time}
        page.append(entry)
    return {
        "items": page,
        "total": len(queue),
        "offset": start,
        "next": ":".join(map(str, (*keys[start + len(page) - 1], page[-1]["id"]))) if page else "",
        "models": models,
        "origins": _origins(state, project_id, models),
        "suggested": _suggested(state, project_id, models),
        "scores": scores,
        "classes": list(project.classes),
        "task": project.task.value,
        "batch": unchecked,
        "suggestions": suggested,
    }
