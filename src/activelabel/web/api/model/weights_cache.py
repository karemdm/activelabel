"""HTTP API of the optional cache of pretrained weights (#891, docs/TRAINING.md, *Weights cache*)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from activelabel.training.environment import weights_cache
from activelabel.web.api.workspace.features import ENVIRONMENT_KINDS
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class CacheSetting(BaseModel):
    """Body of PUT /training/weights-cache."""

    enabled: bool


class ClearCache(BaseModel):
    """Body of DELETE /training/weights-cache."""

    confirm: bool = False


def _report(state: AppState) -> dict[str, Any]:
    """The state of the cache.

    Args:
        state: The shared state of the application.

    Returns:
        ``{enabled, bytes, offline}``.
    """
    workspace = state.settings.workspace
    return {
        "enabled": weights_cache.enabled(workspace),
        "bytes": weights_cache.size(workspace),
        "offline": weights_cache.offline(),
    }


@router.get("/training/weights-cache")
def get_weights_cache(state: AppState = STATE) -> dict[str, Any]:
    """Whether the weights cache is on, how much disk it takes and whether the offline mode is on.

    Args:
        state: The shared state of the application.

    Returns:
        ``{enabled, bytes, offline}``.
    """
    return _report(state)


@router.put("/training/weights-cache")
def set_weights_cache(body: CacheSetting, state: AppState = STATE) -> dict[str, Any]:
    """Turn the weights cache on or off.

    The files already in the cache stay, and the jobs that run use the setting they started with.

    Args:
        body: ``{"enabled": true}`` or ``false``.
        state: The shared state of the application.

    Returns:
        The state afterwards (as :func:`get_weights_cache`).
    """
    weights_cache.set_enabled(state.settings.workspace, body.enabled)
    return _report(state)


@router.delete("/training/weights-cache")
def clear_weights_cache(body: ClearCache, state: AppState = STATE) -> dict[str, Any]:
    """Delete the cached weights (the next job that needs a model downloads it again).

    Args:
        body: ``{"confirm": true}``.
        state: The shared state of the application.

    Returns:
        The state afterwards, with ``freed`` (the bytes deleted).

    Raises:
        ApiError: 400 ``confirm_required`` without the confirmation; 409 ``busy_training`` while a training
            run, pre-annotation, export or similarity map waits or runs (it may be using the cache).
    """
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Confirm the removal of the cached weights.")
    if any(item["kind"] in ENVIRONMENT_KINDS for item in state.scheduler.snapshot()["items"]):
        raise ApiError(
            409,
            "busy_training",
            "Wait for the training, export or pre-annotation of this project to finish, or cancel it.",
        )
    freed = weights_cache.clear(state.settings.workspace)
    return {**_report(state), "freed": freed}
