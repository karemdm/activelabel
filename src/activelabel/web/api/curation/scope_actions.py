"""HTTP API of the actions on a scope of the similarity map (#1291).

They tag or exclude every image of a cluster or of a drawn group, not only the ones on the page of the
gallery; each action is the one the gallery runs on a selection.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from activelabel.curation.similarity import scope as map_scope
from activelabel.images.tags import add_tag
from activelabel.web.api.data.images import ImageIds, exclude_images
from activelabel.web.core.api_common import task_image_ids
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
TAG_MAX = 50  # characters of a tag


class Scope(BaseModel):
    """A scope of the map: a cluster (``group``, ``-1`` for the images left without one) or a drawn group.

    With ``task``, only the images of that task count (the map of a task, #1293). With ``ids``, the scope is a
    selection made on the map (a box, a lasso or a click on a cluster, #1406): those images of the project.
    """

    group: int | None = Field(None, ge=-1)
    drawn: str = ""
    task: int | None = None
    ids: list[str] | None = Field(None, max_length=200_000)


class TagBody(Scope):
    """Body of POST /projects/{id}/curation/scope/tag."""

    tag: str = Field(max_length=TAG_MAX)


def _scope_ids(
    state: AppState, project_id: int, group: int | None, drawn: str, task: int | None
) -> list[str]:
    """The images of a cluster or drawn group of the map, of the project or of one task.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        group: The cluster (``-1``: the images left without one), or None.
        drawn: The drawn group, or empty.
        task: The task whose images count, or None.

    Returns:
        The ids, active and excluded, in the order of the project.

    Raises:
        ApiError: 404 ``task_not_found``.
    """
    in_task = task_image_ids(state, project_id, task) if task is not None else None
    return map_scope.scope_ids(
        state.store.dir(project_id), state.manifest(project_id).ids(), group, drawn, in_task
    )


def scope_image_ids(state: AppState, project_id: int, scope: Scope) -> list[str]:
    """The images of a scope.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.
        scope: The cluster, the drawn group or the selection of images.

    Returns:
        Their ids.

    Raises:
        ApiError: 400 ``scope_missing`` without a cluster, a group or a selection, 404 ``task_not_found``, 409
            ``scope_empty`` when it has no image (in the task).
    """
    if scope.group is None and not scope.drawn and scope.ids is None:
        raise ApiError(400, "scope_missing", "Choose a cluster, a group or some images of the map.")
    state.project(project_id)  # 404 for a project that does not exist
    if scope.ids is not None:
        wanted = set(scope.ids)
        known = _scope_ids(state, project_id, None, "", scope.task)
        ids = [i for i in known if i in wanted]
    else:
        ids = _scope_ids(state, project_id, scope.group, scope.drawn, scope.task)
    if not ids:
        raise ApiError(409, "scope_empty", "This cluster or group has no image.")
    return ids


@router.post("/projects/{project_id}/curation/scope/tag")
def tag_scope(project_id: int, body: TagBody, state: AppState = STATE) -> dict[str, Any]:
    """Add a tag to every image of a cluster or drawn group.

    Args:
        project_id: Id of the project.
        body: The scope and the tag.
        state: The shared state of the application.

    Returns:
        ``{total, changed}``: the images of the scope and how many got the tag (the others had it).

    Raises:
        ApiError: 400 ``tag_invalid`` for an empty or reserved tag (plus the errors of the scope).
    """
    ids = scope_image_ids(state, project_id, body)
    try:
        changed = add_tag(state.store.dir(project_id), ids, body.tag)
    except ValueError:
        raise ApiError(400, "tag_invalid", "Type a tag (not excluded or exclude).") from None
    return {"total": len(ids), "changed": changed}


@router.post("/projects/{project_id}/curation/scope/exclude")
def exclude_scope(project_id: int, body: Scope, state: AppState = STATE) -> dict[str, Any]:
    """Exclude every image of a cluster or drawn group from the dataset, as "Exclude" does on a selection.

    Args:
        project_id: Id of the project.
        body: The scope.
        state: The shared state of the application.

    Returns:
        ``{total, changed}``: the images of the scope and how many were excluded now (the others were
        already).
    """
    ids = scope_image_ids(state, project_id, body)
    changed = exclude_images(project_id, ImageIds(ids=ids, reason="manual"), state)["changed"]
    return {"total": len(ids), "changed": changed}
