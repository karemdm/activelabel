"""The example project endpoint: a project made of a small public dataset shipped with the package (#1457)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, Field

from activelabel.core.errors import CodedError
from activelabel.web.api.workspace.projects import project_overview
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.example_project import create_example_project

router = APIRouter(prefix="/api")


class NewExample(BaseModel):
    """Body of POST /projects/example."""

    name: str = Field(max_length=200)
    description: str = Field("", max_length=2000)


@router.post("/projects/example")
def create_example(body: NewExample, state: AppState = STATE) -> dict[str, Any]:
    """Create the example project: real photos in four classes, part of them already labelled.

    Args:
        body: The name wanted (a number is added when it is taken) and the description.
        state: The shared state of the application.

    Returns:
        The project (see :func:`project_overview`).
    """
    try:
        project = create_example_project(state.store, body.name, body.description)
    except CodedError as exc:
        raise bad_request(exc) from exc
    return project_overview(state, project)
