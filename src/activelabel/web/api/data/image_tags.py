"""Routes of the tag editor of Images: the tags of some images, and renaming a tag in the whole project.

Adding a tag to images and taking it off use the routes of a scope (``curation/scope/tag`` and ``untag`` with
``ids``). A tag only helps to find images again: the model, its measures and the counts never read it.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import Field

from activelabel.images.saved_filters import rename_tag_in_views
from activelabel.images.tags import image_tags, rename_tag, tags_of
from activelabel.web.core.api_common import ID_LIST_MAX, STATE, Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the router of the images, which adds /api
TAG_MAX = 50  # characters of a tag, as the scope routes take it


class TagsOfBody(Body):
    """Body of POST /projects/{id}/images/tags/of."""

    ids: list[str] = Field(max_length=ID_LIST_MAX)


class RenameBody(Body):
    """Body of PATCH /projects/{id}/images/tags."""

    tag: str = Field(max_length=TAG_MAX)
    to: str = Field(max_length=TAG_MAX)


@router.post("/projects/{project_id}/images/tags/of")
def image_tags_of(project_id: int, body: TagsOfBody, state: AppState = STATE) -> dict[str, Any]:
    """The tags of some images, as the tag editor lists them.

    Args:
        project_id: Id of the project.
        body: The image ids.
        state: The shared state of the application.

    Returns:
        ``{images: {id: [tags]}}``, only for the images that have tags.
    """
    state.project(project_id)  # 404 for a project that does not exist
    return {"images": tags_of(state.store.dir(project_id), body.ids)}


@router.patch("/projects/{project_id}/images/tags")
def rename_image_tag(project_id: int, body: RenameBody, state: AppState = STATE) -> dict[str, Any]:
    """Rename a tag on every image and in the saved filters; renaming it onto another tag joins the two.

    Args:
        project_id: Id of the project.
        body: The tag and its new name.
        state: The shared state of the application.

    Returns:
        ``{name, images}``: the new name and how many images have the tag renamed.

    Raises:
        ApiError: 400 ``tag_invalid`` for an empty, reserved or comma name.
    """
    project_dir = state.store.dir(project_id)
    with state.existing(project_id):  # a deleted project answers 404, its folder is not made again (#4533)
        try:
            changed = rename_tag(project_dir, body.tag, body.to)
        except ValueError:
            message = "Type a tag without commas (not excluded or exclude)."
            raise ApiError(400, "tag_invalid", message) from None
        old, new = image_tags([body.tag]), image_tags([body.to])
        if old and new:  # the saved filters that use the tag follow its new name (#4532)
            rename_tag_in_views(project_dir, old[0], new[0])
    return {"name": body.to.strip(), "images": changed}
