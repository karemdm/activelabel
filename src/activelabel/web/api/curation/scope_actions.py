"""HTTP API of the actions on a scope of the similarity map (#1291).

They tag or exclude every image of a cluster or of a drawn group, not only the ones on the page of the
gallery; each action is the one the gallery runs on a selection.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import Field

from activelabel.core.constants import EXCLUDED
from activelabel.images.manifest import active_among
from activelabel.images.tags import add_tag, remove_tag
from activelabel.web.core.api_common import STATE
from activelabel.web.core.errors import ApiError
from activelabel.web.core.fiftyone_follow import follow_images
from activelabel.web.core.map_scope import Scope, scope_image_ids
from activelabel.web.core.state import AppState

router = APIRouter(prefix="/api")
TAG_MAX = 50  # characters of a tag
NAME_MAX = 120  # characters of the name of a cluster or drawn group


class TagBody(Scope):
    """Body of POST /projects/{id}/curation/scope/tag."""

    tag: str = Field(max_length=TAG_MAX)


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
        ApiError: 400 ``tag_invalid`` for an empty, reserved or comma tag (plus the errors of the scope).
    """
    with state.existing(project_id):  # a deleted project answers 404, its folder is not made again (#4533)
        ids = scope_image_ids(state, project_id, body)
        try:
            changed = add_tag(state.store.dir(project_id), ids, body.tag)
        except ValueError:
            message = "Type a tag without commas (not excluded or exclude)."
            raise ApiError(400, "tag_invalid", message) from None
    return {"total": len(ids), "changed": changed}


@router.post("/projects/{project_id}/curation/scope/untag")
def untag_scope(project_id: int, body: TagBody, state: AppState = STATE) -> dict[str, Any]:
    """Take a tag off every image of a cluster, drawn group or selection (the other tags stay).

    Args:
        project_id: Id of the project.
        body: The scope and the tag.
        state: The shared state of the application.

    Returns:
        ``{total, changed}``: the images of the scope and how many had the tag and lost it.
    """
    with state.existing(project_id):
        ids = scope_image_ids(state, project_id, body)
        return {"total": len(ids), "changed": remove_tag(state.store.dir(project_id), ids, body.tag)}


class ExcludeBody(Scope):
    """Body of POST /projects/{id}/curation/scope/exclude: the scope and its name (the reason kept)."""

    name: str = Field("", max_length=NAME_MAX)


@router.post("/projects/{project_id}/curation/scope/exclude")
def exclude_scope(project_id: int, body: ExcludeBody, state: AppState = STATE) -> dict[str, Any]:
    """Exclude every image of a cluster or drawn group from the dataset, as "Exclude" does on a selection.

    Args:
        project_id: Id of the project.
        body: The scope and its name (the reason shown with each excluded image: ``map:<name>``).
        state: The shared state of the application.

    Returns:
        ``{total, changed, ids}``: the images of the scope, how many were excluded now (the others were
        already) and their ids (what an undo restores).
    """
    manifest = state.manifest(project_id)
    ids = scope_image_ids(state, project_id, body)
    now = active_among(manifest, ids)
    changed = manifest.set_status(now, EXCLUDED, f"map:{body.name}" if body.name else "map")
    follow_images(state, project_id)  # an open FiftyOne shows them excluded at once (#1828)
    return {"total": len(ids), "changed": changed, "ids": now}
