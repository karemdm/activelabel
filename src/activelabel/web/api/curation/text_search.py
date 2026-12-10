"""HTTP API of the text search and the zero-shot classification of the curation (#624).

Both use the similarity map's embeddings made by an image-text model (OpenCLIP or SigLIP). The images found
or classified are shown by the image listing (``GET /projects/{id}/images`` with ``text_query`` or
``zero_shot``, :mod:`activelabel.web.api.data.image_list`).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from activelabel.core.errors import CodedError
from activelabel.curation.similarity import embedding_models
from activelabel.curation.similarity import index as similarity
from activelabel.curation.similarity import job as similarity_job
from activelabel.curation.text_search import job as text_search_job
from activelabel.curation.text_search import search as text_search
from activelabel.jobs.tool_job import JobRunning
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
#: Coded errors that are a conflict with the state of the project (the others are bad input: 400).
CONFLICTS = ("similarity_map_needed", "text_model_needed", "text_environment_needed")


class SearchBody(BaseModel):
    """Body of POST /projects/{id}/curation/text-search."""

    query: str


class ZeroShotBody(BaseModel):
    """Body of POST /projects/{id}/curation/zero-shot."""

    template: str = text_search.DEFAULT_TEMPLATE


def _coded(exc: CodedError) -> ApiError:
    """The HTTP error of a refused request: 409 for a conflict with the project or a running job, else 400.

    Args:
        exc: The coded error.

    Returns:
        The API error, with the code and params of ``exc``.
    """
    conflict = exc.code in CONFLICTS or isinstance(exc, JobRunning)
    return ApiError(409 if conflict else 400, exc.code, str(exc), **exc.params)


def _available(state: AppState, project_id: int) -> dict[str, Any]:
    """Whether the map can be searched by text, and what the interface says about it.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        ``{ready, reason, model, label, classes, template}``: ``reason`` is the code of what is missing
        (``similarity_map_needed`` or ``text_model_needed``, ``""`` when ready); ``model`` and ``label``
        the map's model; ``classes`` the classes a zero-shot classification would use (empty when the project
        cannot have one); ``template`` the default prompt of a class.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    backbone = str(similarity.SimilarityStore(project_dir).read().get("backbone") or "")
    reason = ""
    try:
        text_search_job.map_model(project_dir)
    except CodedError as exc:
        reason = exc.code
    try:
        classes = text_search_job.zero_shot_classes(project)
    except CodedError:
        classes = []
    known = {m.key: m.label for m in embedding_models.MODELS}
    return {
        "ready": not reason,
        "reason": reason,
        "model": backbone,
        "label": known.get(backbone, backbone),
        "classes": classes,
        "template": text_search.DEFAULT_TEMPLATE,
    }


def _search_shown(data: dict[str, Any]) -> dict[str, Any]:
    """A search as the interface shows it: the scores stay on the server (the image listing pages them).

    Args:
        data: The saved state.

    Returns:
        The state without ``scores``.
    """
    return {k: v for k, v in data.items() if k != "scores"}


def _zero_shot_shown(data: dict[str, Any]) -> dict[str, Any]:
    """A classification as the interface shows it: the summary per class, not every prediction.

    Args:
        data: The saved state.

    Returns:
        The state without ``predictions``.
    """
    return {k: v for k, v in data.items() if k != "predictions"}


def _refuse_while_busy(state: AppState, project_id: int, kind: str) -> None:
    """Refuse a new job while the same one or the similarity map is queued or running.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        kind: ``text_search`` or ``zero_shot``.

    Raises:
        ApiError: 409 ``text_search_running`` / ``zero_shot_running``, or 409 ``similarity_running`` (the
            embeddings are being replaced).
    """
    project_dir = state.store.dir(project_id)
    if text_search_job.state(state.runner, project_dir, kind).get("status") in text_search_job.ACTIVE:
        raise ApiError(409, f"{kind}_running", "This is already being computed.")
    active = {r.id for r in state.manifest(project_id).active()}
    if similarity_job.state(state.runner, project_dir, active).get("status") in similarity_job.ACTIVE:
        raise ApiError(409, "similarity_running", "The similarity map is being computed.")


@router.get("/projects/{project_id}/curation/text-search")
def text_search_state(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The text search and the zero-shot classification of a project, and whether they can be asked for.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{available, search, zero_shot}``: see :func:`_available`; the state of the search (status,
        ``asked``: the description of the job queued or running last; and the last result: ``query``,
        ``images``) and of the classification (status, ``asked``: its template; the last result:
        ``template``, ``classes``, ``summary``), ``{}`` before the first, each with ``outdated`` when the
        map's model changed since the result.
    """
    available = _available(state, project_id)
    project_dir = state.store.dir(project_id)
    return {
        "available": available,
        "search": _search_shown(text_search_job.state(state.runner, project_dir, text_search_job.SEARCH)),
        "zero_shot": _zero_shot_shown(
            text_search_job.state(state.runner, project_dir, text_search_job.ZERO_SHOT)
        ),
    }


@router.post("/projects/{project_id}/curation/text-search")
def start_text_search(project_id: int, body: SearchBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue a search of the images by a description (CPU lane of the global queue).

    Args:
        project_id: Id of the project.
        body: The description.
        state: The shared state of the application.

    Returns:
        The state of the search, queued.

    Raises:
        ApiError: 409 ``text_search_running``, ``similarity_running``, ``similarity_map_needed``,
            ``text_model_needed`` or ``text_environment_needed``; 400 ``text_query_empty`` or
            ``text_query_long``.
    """
    project = state.project(project_id)
    _refuse_while_busy(state, project_id, text_search_job.SEARCH)
    try:
        saved = text_search_job.start_search(state.runner, project, state.store.dir(project_id), body.query)
    except CodedError as exc:
        raise _coded(exc) from None
    return _search_shown(saved)


@router.post("/projects/{project_id}/curation/text-search/cancel")
def cancel_text_search(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a queued or running search (the previous one stays).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state of the search.
    """
    state.project(project_id)
    data = text_search_job.cancel(
        state.runner, project_id, state.store.dir(project_id), text_search_job.SEARCH
    )
    return _search_shown(data)


@router.post("/projects/{project_id}/curation/zero-shot")
def start_zero_shot(
    project_id: int, body: ZeroShotBody | None = None, state: AppState = STATE
) -> dict[str, Any]:
    """Queue a zero-shot classification of the images with the project's classes (CPU lane).

    The suggestions are kept apart from the labels (``zero_shot.json`` and the FiftyOne field
    ``zero_shot``): nothing the person labelled changes.

    Args:
        project_id: Id of the project.
        body: The prompt of each class (``{}`` is the class).
        state: The shared state of the application.

    Returns:
        The state of the classification, queued.

    Raises:
        ApiError: 409 ``zero_shot_running``, ``similarity_running``, ``similarity_map_needed``,
            ``text_model_needed`` or ``text_environment_needed``; 400 ``zero_shot_needs_classes``,
            ``zero_shot_template``, ``text_query_empty`` or ``text_query_long``.
    """
    project = state.project(project_id)
    _refuse_while_busy(state, project_id, text_search_job.ZERO_SHOT)
    template = body.template if body else text_search.DEFAULT_TEMPLATE
    try:
        saved = text_search_job.start_zero_shot(state.runner, project, state.store.dir(project_id), template)
    except CodedError as exc:
        raise _coded(exc) from None
    return _zero_shot_shown(saved)


@router.post("/projects/{project_id}/curation/zero-shot/cancel")
def cancel_zero_shot(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a queued or running classification (the previous suggestions stay).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state of the classification.
    """
    state.project(project_id)
    data = text_search_job.cancel(
        state.runner, project_id, state.store.dir(project_id), text_search_job.ZERO_SHOT
    )
    return _zero_shot_shown(data)
