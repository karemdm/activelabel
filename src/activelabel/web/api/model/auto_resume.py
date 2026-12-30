"""HTTP API of the automatic resume after a restart (#3436): whether work a stop of the server cut goes on."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from activelabel.training.runs import auto_resume
from activelabel.web.core.api_common import Body
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class AutoResumeSetting(Body):
    """Body of PUT /training/auto-resume."""

    enabled: bool


@router.get("/training/auto-resume")
def get_auto_resume(state: AppState = STATE) -> dict[str, Any]:
    """Whether the trainings and pre-annotations a restart cut go on by themselves at the next start.

    Args:
        state: The shared state of the application.

    Returns:
        ``{enabled}``.
    """
    return {"enabled": auto_resume.enabled(state.settings.workspace)}


@router.put("/training/auto-resume")
def set_auto_resume(body: AutoResumeSetting, state: AppState = STATE) -> dict[str, Any]:
    """Turn the automatic resume on or off; it applies at the next start of the server.

    Args:
        body: ``{"enabled": true}`` or ``false``.
        state: The shared state of the application.

    Returns:
        The setting afterwards (as :func:`get_auto_resume`).
    """
    auto_resume.set_enabled(state.settings.workspace, body.enabled)
    return get_auto_resume(state)
