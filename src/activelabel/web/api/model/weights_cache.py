"""HTTP API of the optional cache of pretrained weights (#891, docs/TRAINING.md, *Weights cache*)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from activelabel.training.environment import weights_cache
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.features_report import (
    refuse_leftover,
    refuse_while_environment_in_use,
    stop_warm_workers,
)
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class CacheSetting(Body):
    """Body of PUT /training/weights-cache."""

    enabled: bool


class ClearCache(Body):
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
def clear_weights_cache(body: ClearCache | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Delete the cached weights (the next job that needs a model downloads it again).

    Args:
        body: ``{"confirm": true}``.
        state: The shared state of the application.

    Returns:
        The state afterwards, with ``freed`` (the bytes deleted).

    Raises:
        ApiError: 400 ``confirm_required`` without the confirmation; 409 ``busy_training`` while a training
            run, pre-annotation, export or similarity map waits or runs (it may be using the cache); 409
            ``weights_cache_in_use`` when part of the cache stays on disk (warm workers are stopped first).
    """
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the removal of the cached weights.")
    refuse_while_environment_in_use(state)
    stop_warm_workers()  # they may hold weights of the cache open (#3862)
    freed = weights_cache.clear(state.settings.workspace)
    refuse_leftover(weights_cache.cache_dir(state.settings.workspace), "weights_cache_in_use")
    return {**_report(state), "freed": freed}
