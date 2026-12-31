"""HTTP API of App settings › Storage: the data folder and the caches the app makes again (#4059).

``GET /api/storage`` says what each cache holds and where the folders are, and which job holds the queue;
``POST /api/storage/{kind}/clear`` clears the thumbnails, the embeddings kept on the way (all, or those of
one ``project``) or the export zips (``web/core/app_caches.py``). Clearing is refused with 409
``busy_training`` while any job is queued or running, as in Continuous Learning. The weights cache keeps its
own routes (``web/api/model/weights_cache.py``) and the training environment its own (``features.py``).
"""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query

from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.web.core import app_caches
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api/storage")
STATE = Depends(get_state)


def _busy(state: AppState) -> dict[str, Any] | None:
    """The job that holds the queue, as the page names it.

    Args:
        state: The shared state of the application.

    Returns:
        ``{job, project}`` of the first queued or running job (as the ``busy_training`` error names it);
        None when the queue is empty.
    """
    items = state.scheduler.snapshot()["items"]
    return dict(state.busy_training_error(items).params) if items else None


@router.get("")
def storage_report(state: AppState = STATE) -> dict[str, Any]:
    """What the caches hold, where their folders are and whether a job keeps them from being cleared.

    Args:
        state: The shared state of the application.

    Returns:
        ``busy`` (``{job, project}`` or None), ``files`` (how many files each cache holds), ``embeddings``
        (per project), ``weights`` (the models of the weights cache), ``environment`` (``{installed}``) and
        ``paths`` (``home``, ``weights``, ``exports`` and ``environment``).
    """
    workspace = state.settings.workspace
    projects = [(p.id, p.name, state.store.dir(p.id)) for p in state.store.list()]
    found = app_caches.report(workspace, projects)
    env = TrainingEnvironment(workspace)
    found["paths"]["environment"] = str(env.path)
    found["environment"] = {"installed": env.python().exists()}  # no Python run: the page opens at once
    found["busy"] = _busy(state)
    return found


@router.post("/{kind}/clear")
def clear_cache(
    kind: str,
    project: Annotated[int | None, Query(ge=1)] = None,
    state: AppState = STATE,
) -> dict[str, Any]:
    """Clear one cache: the thumbnails, the embeddings kept on the way (or those of one project) or the zips.

    Args:
        kind: ``thumbs``, ``embeddings`` or ``exports`` (:data:`app_caches.KINDS`).
        project: Only with ``embeddings``: the project whose embeddings go.
        state: The shared state of the application.

    Returns:
        ``{kind, files}``: the cache and how many files were removed.

    Raises:
        ApiError: 404 ``unknown_cache`` for another kind; 400 ``cache_project_kind`` for a ``project``
            with another kind than ``embeddings``; 404 when the project does not exist; 409
            ``busy_training`` while a job is queued or running.
    """
    if kind not in app_caches.KINDS:
        raise ApiError(404, "unknown_cache", f"There is no cache '{kind}'.", kind=kind)
    if project is not None and kind != "embeddings":
        raise ApiError(400, "cache_project_kind", "Only the embeddings are cleared by project.", kind=kind)
    if project is not None:
        state.project(project)
    items = state.scheduler.snapshot()["items"]
    if items:
        raise state.busy_training_error(items)
    workspace = state.settings.workspace
    folders = [state.store.dir(project)] if project else [state.store.dir(p.id) for p in state.store.list()]
    if kind == "exports":
        files = app_caches.clear_exports(workspace)
    elif kind == "embeddings":
        files = app_caches.clear_embeddings(folders)
    else:
        files = app_caches.clear_thumbs(folders)
    return {"kind": kind, "files": files}
