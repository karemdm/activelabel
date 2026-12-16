"""HTTP API of the class given to many images at once, and its undo (see ``annotations.bulk``)."""

from __future__ import annotations

from dataclasses import fields
from typing import Any

from fastapi import APIRouter
from fastapi.params import Query as QueryInfo
from pydantic import BaseModel, Field

from activelabel.annotations import bulk
from activelabel.core.errors import CodedError
from activelabel.web.api.data.image_list import ImageQuery, list_images
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
CONFLICTS = ("bulk_conflicts", "classes_new", "undo_not_found")  # HTTP 409 / 404; the other refusals are 400
NOT_FOUND = ("undo_not_found",)
MAX_IMAGES = 100_000


class BulkBody(BaseModel):
    """Body of POST ``/projects/{id}/labels/bulk``: the images (ids or a filter), the class and the mode.

    Attributes:
        ids: the images to change.
        filter: instead of ``ids``: the query parameters of the image list (``classes``, ``annotated``,
            ``task``, ``job``, ``group``, ...); every image the filter keeps is changed.
        label: the class.
        mode: ``add`` or ``replace`` (see :func:`activelabel.annotations.bulk.bulk_set_class`).
        revisions: the revision of each image as read, by image id (optional).
        add_classes: add the class to the project when it is not there.
        origin: where the images came from (``grid``, ``selection``, ``cluster``, ``group``), kept for undo.
    """

    ids: list[str] | None = Field(None, max_length=MAX_IMAGES)
    filter: dict[str, str | int | float | bool] | None = None
    label: str = Field(min_length=1, max_length=200)
    mode: str = bulk.REPLACE
    revisions: dict[str, str] = {}
    add_classes: bool = False
    origin: str = Field("", pattern="^(grid|selection|cluster|group)?$")


class UndoBody(BaseModel):
    """Body of POST ``/projects/{id}/labels/bulk/undo``."""

    token: str


def filtered_ids(state: AppState, project_id: int, wanted: dict[str, Any]) -> list[str]:
    """The ids of the images an image-list filter keeps (all pages, active images unless ``status`` says).

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        wanted: query parameters of the image list.

    Returns:
        The ids, in the order of the list.

    Raises:
        ApiError: 400 ``filter_invalid`` for an unknown parameter (plus the errors of the list).
    """
    known = {
        f.name: f.default.default if isinstance(f.default, QueryInfo) else f.default
        for f in fields(ImageQuery)
    }
    unknown = sorted(set(wanted) - set(known))
    if unknown:
        raise ApiError(400, "filter_invalid", f"Unknown filter: {', '.join(unknown)}.", filters=unknown)
    query = ImageQuery(**{**known, **wanted, "ids_only": True, "facets": False})
    return list_images(project_id, query, state)["ids"]


@router.post("/projects/{project_id}/labels/bulk")
def post_bulk(project_id: int, body: BulkBody, state: AppState = STATE) -> dict[str, Any]:
    """Give a class to many images (all or none), keeping a safety copy and a token to undo it.

    Args:
        project_id: Id of the project.
        body: The images (``ids`` or ``filter``), the class, the mode and the revisions read.
        state: The shared state of the application.

    Returns:
        ``{changed, unchanged, revisions, classes_added, backup, undo, classes}``.

    Raises:
        ApiError: 400 ``bulk_ids_or_filter`` (give one of them), 404 ``image_not_found`` (an id is not in the
            project), 409 ``bulk_conflicts`` (nothing written: ``images`` lists ``{id, problem}``) or
            ``classes_new``, 400 for the other refusals.
    """
    state.project(project_id)
    if (body.ids is None) == (body.filter is None):
        raise ApiError(400, "bulk_ids_or_filter", "Give either ids or a filter.")
    ids = body.ids if body.ids is not None else filtered_ids(state, project_id, body.filter or {})
    known = set(state.manifest(project_id).ids())
    missing = [i for i in ids if i not in known]
    if missing:
        raise ApiError(
            404, "image_not_found", f"{len(missing)} images are not in the project.", ids=missing[:20]
        )
    state.busy(project_id)
    try:
        result = bulk.bulk_set_class(
            state.store,
            project_id,
            ids,
            body.label.strip(),
            body.mode,
            body.revisions,
            body.add_classes,
            body.origin,
        )
    except CodedError as exc:
        raise _api_error(exc) from None
    return {
        "changed": result.changed,
        "unchanged": result.unchanged,
        "revisions": result.revisions,
        "classes_added": result.classes_added,
        "backup": result.backup,
        "undo": result.undo,
        "classes": list(state.project(project_id).classes),
    }


@router.post("/projects/{project_id}/labels/bulk/undo")
def post_undo(project_id: int, body: UndoBody, state: AppState = STATE) -> dict[str, Any]:
    """Undo the last bulk change, when no image of it was edited since.

    Args:
        project_id: Id of the project.
        body: The ``undo`` token the bulk change answered.
        state: The shared state of the application.

    Returns:
        ``{restored, revisions}``.

    Raises:
        ApiError: 404 ``undo_not_found``, 409 ``bulk_conflicts`` (nothing written).
    """
    state.project(project_id)
    state.busy(project_id)
    try:
        return bulk.undo_bulk(state.store, project_id, body.token)
    except CodedError as exc:
        raise _api_error(exc) from None


def _api_error(exc: CodedError) -> Exception:
    """The HTTP error of a refusal: 404 for a spent token, 409 for a conflict, 400 for the rest.

    Args:
        exc: the refusal.

    Returns:
        The error to raise.
    """
    if exc.code in NOT_FOUND:
        return ApiError(404, exc.code, str(exc), **exc.params)
    if exc.code in CONFLICTS:
        return ApiError(409, exc.code, str(exc), **exc.params)
    return bad_request(exc)
