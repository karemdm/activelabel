"""HTTP API of the integrity check of a project (#847): missing files, broken versions, stray annotations."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from activelabel.integrity import check_project
from activelabel.web.api_common import STATE
from activelabel.web.state import AppState

router = APIRouter(prefix="/api")


@router.get("/projects/{project_id}/integrity")
def project_integrity(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Check what the records of a project point to; nothing is changed.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The report of :func:`activelabel.integrity.check_project` as a dict.
    """
    state.manifest(project_id)  # 404 for an unknown project
    return check_project(state.store.dir(project_id)).as_dict()
