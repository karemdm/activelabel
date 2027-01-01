"""HTTP API of the marks of the images: the check of Check labels and the flag for review.

The check is #4077 (``labels.marks``), the flag "look at this image again" #4078 (``labels.flags``). As in
Continuous Learning (``web/api/images/images_marks_api.py``): ``checked/add`` checks the labels of some images
and ``checked/remove`` takes the check back (the Undo of a check); ``flags/add`` flags images (with an
optional note) and ``flags/remove`` takes the flag off. ``geometry-ignored`` ignores one finding of the
geometry checks of an image, or takes the ignore back (#4079, ``labels.geometry_ignores``).
"""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter
from pydantic import Field

from activelabel.images.manifest import Manifest
from activelabel.labels import flags, geometry_ignores, marks
from activelabel.labels.model import load_annotations_readonly
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix
MAX_IMAGES = 500  # images of one request: a check is one image, the undo of a walk a few


class IdsBody(Body):
    """Body of POST ``/projects/{id}/checked/add`` and ``/checked/remove``: the images."""

    ids: list[str] = Field(min_length=1, max_length=MAX_IMAGES)


class FlagBody(IdsBody):
    """Body of POST ``/projects/{id}/flags/add``: the images and the note (empty for none)."""

    note: str = Field(default="", max_length=1000)  # kept to ``flags.NOTE_MAX`` characters


class IgnoreBody(Body):
    """Body of POST ``/projects/{id}/geometry-ignored``: the finding, the object and whether to ignore it."""

    id: str = Field(min_length=1, max_length=200)
    kind: Literal["tiny", "duplicate", "inside", "self_intersection", "islands"]
    shape: list[Any] = Field(min_length=4, max_length=4)  # [class, box, outlines, holes] of the object
    on: bool = True


@router.post("/projects/{project_id}/checked/add")
def post_checked_add(project_id: int, body: IdsBody, state: AppState = STATE) -> dict[str, Any]:
    """Check the labels of images (Confirm, C); an image without a label is left alone.

    Args:
        project_id: Id of the project.
        body: The images.
        state: The shared state of the application.

    Returns:
        ``{checked}``: when each image checked now was checked (``{id: time}``).
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    annotations = load_annotations_readonly(project_dir)
    images = annotations.images if annotations else {}
    return {"checked": marks.check(project_dir, body.ids, images)}


@router.post("/projects/{project_id}/checked/remove")
def post_checked_remove(project_id: int, body: IdsBody, state: AppState = STATE) -> dict[str, Any]:
    """Take the check off the labels of images (the Undo of a check).

    Args:
        project_id: Id of the project.
        body: The images.
        state: The shared state of the application.

    Returns:
        ``{removed}``: the ids that had a check.
    """
    state.project(project_id)
    return {"removed": marks.uncheck(state.store.dir(project_id), body.ids)}


@router.post("/projects/{project_id}/flags/add")
def post_flags_add(project_id: int, body: FlagBody, state: AppState = STATE) -> dict[str, Any]:
    """Flag images for review, or change the note of images already flagged (Shift+M, #4078).

    Args:
        project_id: Id of the project.
        body: The images (an id that is not an active image of the project is left out) and the note.
        state: The shared state of the application.

    Returns:
        ``{flagged}``: the flag of each image flagged now or whose note changed (``{id: {note, at}}``).
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    active = set(Manifest(project_dir).active_ids())
    return {"flagged": flags.flag(project_dir, [i for i in body.ids if i in active], body.note)}


@router.post("/projects/{project_id}/flags/remove")
def post_flags_remove(project_id: int, body: IdsBody, state: AppState = STATE) -> dict[str, Any]:
    """Take the flag off images (Unflag, or the Undo of a flag).

    Args:
        project_id: Id of the project.
        body: The images.
        state: The shared state of the application.

    Returns:
        ``{removed}``: the ids that had a flag.
    """
    state.project(project_id)
    return {"removed": flags.unflag(state.store.dir(project_id), body.ids)}


@router.post("/projects/{project_id}/geometry-ignored")
def post_geometry_ignored(project_id: int, body: IgnoreBody, state: AppState = STATE) -> dict[str, Any]:
    """Ignore one geometry finding of an image ("Ignore this" on the strip), or take the ignore back (Undo).

    Args:
        project_id: Id of the project.
        body: The image, the kind of the finding, the object and ``on`` (False to take the ignore back).
        state: The shared state of the application.

    Returns:
        ``{ignored}``: the ignores of the image now.

    Raises:
        ApiError: the image is not an active image of the project (``image_not_found``).
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    if body.id not in set(Manifest(project_dir).active_ids()):
        raise ApiError(404, "image_not_found", "This image is not in the project.")
    return {"ignored": geometry_ignores.set_ignored(project_dir, body.id, body.kind, body.shape, body.on)}
