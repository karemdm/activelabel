"""HTTP API of the uniqueness of the images of the curation (scores over the similarity map's embeddings)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from activelabel.core.errors import CodedError
from activelabel.curation.similarity import index as similarity
from activelabel.curation.uniqueness import job as uniqueness_job
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


def _shown(state: AppState, project_id: int, scores: bool = True) -> dict[str, Any]:
    """The state of the uniqueness with ``outdated`` and ``other_model``.

    ``outdated``: the scored images differ from the active ones. ``other_model``: the similarity map now was
    made with another model than the scores, so they have to be computed again.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        scores: Keep the ``scores`` in the answer; False answers ``scored`` (how many) instead, for polling.

    Returns:
        The saved state (``{}`` when it was never computed).
    """
    state.project(project_id)  # 404 for an unknown project
    data = uniqueness_job.state(state.runner, state.store.dir(project_id))
    if not data:
        return {}
    scored = data.get("scores")
    outdated = False
    if data.get("status") == "done" and isinstance(scored, dict):  # images without embeddings are `missing`
        active = {r.id for r in state.manifest(project_id).active()}  # only once done (#902)
        outdated = bool(set(scored) - active) or len(active - set(scored)) != data.get("missing", 0)
    if not scores:
        data = {k: v for k, v in data.items() if k != "scores"}
        data["scored"] = len(scored) if isinstance(scored, dict) else 0
    map_model = similarity.SimilarityStore(state.store.dir(project_id)).read().get("backbone")
    other_model = bool(map_model and data.get("backbone") and map_model != data["backbone"])
    return {**data, "outdated": outdated, "other_model": other_model}


@router.get("/projects/{project_id}/curation/uniqueness")
def uniqueness_state(project_id: int, scores: bool = True, state: AppState = STATE) -> dict[str, Any]:
    """The uniqueness of a project: state of the computation and, once done, the score of each image.

    Args:
        project_id: Id of the project.
        scores: ``false`` leaves the scores out (``scored`` says how many): a light answer to poll while the
            computation runs (#902).
        state: The shared state of the application.

    Returns:
        The saved state (``{}`` when it was never computed) with ``outdated``.
    """
    return _shown(state, project_id, scores)


@router.post("/projects/{project_id}/curation/uniqueness")
def start_uniqueness(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Queue the scoring (CPU lane of the global queue; it needs the similarity map's embeddings).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The saved state, queued.

    Raises:
        ApiError: 409 ``uniqueness_running`` when one is queued or running, 409 ``similarity_map_needed``
            without the embeddings of the similarity map.
    """
    project = state.project(project_id)
    project_dir = state.store.dir(project_id)
    if uniqueness_job.state(state.runner, project_dir).get("status") in uniqueness_job.ACTIVE:
        raise ApiError(409, "uniqueness_running", "The uniqueness is already being computed.")
    try:
        return uniqueness_job.start(state.runner, project, project_dir)
    except CodedError as exc:
        raise ApiError(409, exc.code, str(exc)) from exc


@router.post("/projects/{project_id}/curation/uniqueness/cancel")
def cancel_uniqueness(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel a queued or running scoring (the previous scores stay).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The saved state.
    """
    state.project(project_id)
    return uniqueness_job.cancel(state.runner, project_id, state.store.dir(project_id))
