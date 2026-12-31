"""HTTP API of the time limit of the model processes (#4057), in App settings > General."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import Field

from activelabel.jobs import time_limit
from activelabel.web.core.api_common import Body
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class JobLimitSetting(Body):
    """Body of PUT /settings/job-limit."""

    minutes: int = Field(ge=0, le=time_limit.MAX_MINUTES)


@router.get("/settings/job-limit")
def get_job_limit(state: AppState = STATE) -> dict[str, Any]:
    """The minutes a training, a pre-annotation or another model process may run before it is stopped.

    Args:
        state: The shared state of the application.

    Returns:
        ``{minutes, max}``: 0 means no limit.
    """
    return {"minutes": time_limit.minutes(state.settings.workspace), "max": time_limit.MAX_MINUTES}


@router.put("/settings/job-limit")
def set_job_limit(body: JobLimitSetting, state: AppState = STATE) -> dict[str, Any]:
    """Keep a new limit; it applies to the processes that start from now on.

    Args:
        body: ``{"minutes": 30}``, from 0 (no limit) to one week.
        state: The shared state of the application.

    Returns:
        The setting afterwards (as :func:`get_job_limit`).
    """
    time_limit.set_minutes(state.settings.workspace, body.minutes)
    return get_job_limit(state)
