"""HTTP API of the project templates (#4060), as Continuous Learning ``web/api/projects/templates_api.py``.

``GET /api/templates`` lists them, ``POST /api/templates`` saves one from a project (Save as template in the
⋯ menu of a project), ``DELETE /api/templates/{id}`` removes the file (the projects made from it stay as they
are) and ``GET /api/projects/{id}/template-draft`` gives what a template of a project would hold, for the
previews. ``POST /api/projects`` starts from a template or from the classes of another project
(:func:`start_source`).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Response
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import bad_request
from activelabel.web.core.state import AppState
from activelabel.workspace.project_templates import TemplateStore, draft_of

router = APIRouter(prefix="/api")


class NewTemplate(Body):
    """Body of POST /templates."""

    project: int = Field(ge=1)
    name: str
    description: str = ""


def templates_of(state: AppState) -> TemplateStore:
    """The template store of the workspace.

    Args:
        state: The shared state of the application.

    Returns:
        The store (its folder is made by the first save).
    """
    return TemplateStore(state.settings.workspace)


def start_source(state: AppState, template: str | None, classes_from: int | None) -> dict[str, Any] | None:
    """What a new project starts from: a template, the classes of another project, or nothing.

    Args:
        state: The shared state of the application.
        template: the id of a template, or None.
        classes_from: the id of a project whose type, classes and schema are copied, or None.

    Returns:
        The template (or the draft of the project), or None for an empty project.

    Raises:
        HTTPException: 404 for a template or a project that does not exist.
    """
    try:
        if template:
            return templates_of(state).get(template)
        if classes_from is not None:
            return draft_of(state.project(classes_from))
    except CodedError as exc:
        raise bad_request(exc) from exc
    return None


@router.get("/templates")
def list_templates(state: AppState = STATE) -> dict[str, Any]:
    """The saved templates, by name.

    Args:
        state: The shared state of the application.

    Returns:
        ``{templates}``: each with its id, name, description, task, classes and colors, attributes and schema.
    """
    return {"templates": templates_of(state).list()}


@router.post("/templates", status_code=201)
def create_template(body: NewTemplate, state: AppState = STATE) -> dict[str, Any]:
    """Save a project as a template: its type, classes, colors, attributes and schema, never its images.

    Args:
        body: the project, the name of the template (unique ignoring case) and its description.
        state: The shared state of the application.

    Returns:
        The template saved.
    """
    project = state.project(body.project)
    try:
        return templates_of(state).save(project, body.name, body.description)
    except CodedError as exc:
        raise bad_request(exc) from exc


@router.delete("/templates/{template_id}", status_code=204)
def delete_template(template_id: str, state: AppState = STATE) -> Response:
    """Delete a template; the projects made from it stay as they are.

    Args:
        template_id: the id (``t0001``).
        state: The shared state of the application.

    Returns:
        An empty answer.
    """
    try:
        templates_of(state).delete(template_id)
    except CodedError as exc:
        raise bad_request(exc) from exc
    return Response(status_code=204)


@router.get("/projects/{project_id}/template-draft")
def template_draft(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """What a template of a project would hold, shown before it is saved or used.

    Args:
        project_id: the project.
        state: The shared state of the application.

    Returns:
        The type, classes, colors, attributes and schema of the project.
    """
    return draft_of(state.project(project_id))
