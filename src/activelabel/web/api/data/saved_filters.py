"""Routes of the saved filters of Images: list them, save the filters under a name, rename one, delete one.

Ported from the Continuous Learning (``web/api/images/images_saved_views_api.py``); see
:mod:`activelabel.images.saved_filters`.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import Field

from activelabel.images.saved_filters import add_view, list_views, remove_view, rename_view
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the router of the images, which adds /api
TEXT_MAX = 200  # what a body may carry; the name itself is checked by ``view_name``
LIST_MAX = 1000  # values of one group of the filter


class ViewFilter(Body):
    """What the gallery is filtered by, as the page keeps it (``noFilters`` of gallery_filters.js)."""

    annotated: list[str] = Field(default_factory=list, max_length=LIST_MAX)
    issue: bool = False
    flagged: bool = False
    classes: list[str] = Field(default_factory=list, max_length=LIST_MAX)
    tags: list[str] = Field(default_factory=list, max_length=LIST_MAX)
    size: list[str] = Field(default_factory=list, max_length=LIST_MAX)
    objects: str | None = Field(None, max_length=TEXT_MAX)
    name: str = Field("", max_length=TEXT_MAX)
    # a part of a dataset version: ``3:train``, ``3:fold1`` (#4394)
    split: str | None = Field(None, max_length=TEXT_MAX)


class ViewIn(Body):
    """Body of POST /projects/{id}/views."""

    name: str = Field(max_length=TEXT_MAX)
    filter: ViewFilter


class RenameIn(Body):
    """Body of PATCH /projects/{id}/views/{view_id}: a new name, new filters, or both."""

    name: str | None = Field(None, max_length=TEXT_MAX)
    filter: ViewFilter | None = None


@router.get("/projects/{project_id}/views")
def saved_filters(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The saved filters of a project.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{views: [{id, name, filter}]}`` in the order they were saved.
    """
    state.project(project_id)  # 404 for a project that does not exist
    return {"views": list_views(state.store.dir(project_id))}


@router.post("/projects/{project_id}/views")
def save_filter(project_id: int, body: ViewIn, state: AppState = STATE) -> dict[str, Any]:
    """Save the filters of the gallery under a name.

    Args:
        project_id: Id of the project.
        body: The name and the filters.
        state: The shared state of the application.

    Returns:
        The saved filter: ``{id, name, filter}``.

    Raises:
        CodedError: ``view_name_empty`` or ``view_name_too_long`` (400).
        ConflictError: ``view_name_taken`` (409).
    """
    with state.existing(project_id):  # a deleted project answers 404, its folder is not made again (#4533)
        return add_view(state.store.dir(project_id), body.name, body.filter.model_dump())


@router.patch("/projects/{project_id}/views/{view_id}")
def rename_filter(project_id: int, view_id: str, body: RenameIn, state: AppState = STATE) -> dict[str, Any]:
    """Rename a saved filter, or give it new filters (the values that no longer exist left it, #4586).

    Args:
        project_id: Id of the project.
        view_id: The saved filter.
        body: Its new name, its new filters, or both (what is not given stays).
        state: The shared state of the application.

    Returns:
        The saved filter changed.

    Raises:
        NotFoundError: 404 ``view_not_found``; the refusals of a name as in :func:`save_filter`.
    """
    with state.existing(project_id):
        kept = body.filter.model_dump() if body.filter is not None else None
        return rename_view(state.store.dir(project_id), view_id, body.name, kept)


@router.delete("/projects/{project_id}/views/{view_id}")
def delete_filter(project_id: int, view_id: str, state: AppState = STATE) -> dict[str, Any]:
    """Delete a saved filter (the images are never touched).

    Args:
        project_id: Id of the project.
        view_id: The saved filter.
        state: The shared state of the application.

    Returns:
        The saved filter deleted (what Undo saves again).

    Raises:
        NotFoundError: 404 ``view_not_found``.
    """
    with state.existing(project_id):
        return remove_view(state.store.dir(project_id), view_id)
