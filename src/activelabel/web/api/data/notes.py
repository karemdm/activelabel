"""HTTP API of the notes of the images (the Notes tab of the annotator, #4078, see ``labels.notes``).

As in Continuous Learning (``web/api/images/images_marks_api.py``, the notes): the notes of one image, the
open notes of the other images, a new note, and resolve or open again.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import Field

from activelabel.images.manifest import Manifest
from activelabel.labels import notes
from activelabel.web.core.api_common import STATE, Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

router = APIRouter()  # included by the labels router, which carries the /api prefix


class NoteBody(Body):
    """Body of POST ``/projects/{id}/notes``: the image and the text."""

    image: str = Field(min_length=1, max_length=200)
    text: str = Field(min_length=1, max_length=2000)  # kept to ``notes.TEXT_MAX`` characters


class ResolveBody(Body):
    """Body of POST ``/projects/{id}/notes/{note}/resolve``: resolve it, or open it again."""

    resolved: bool


@router.get("/projects/{project_id}/notes")
def get_notes(project_id: int, image: str | None = None, state: AppState = STATE) -> dict[str, Any]:
    """The notes of one image, or the open notes of every active image (with the name of each image).

    Args:
        project_id: Id of the project.
        image: The image; none for the open notes of every active image.
        state: The shared state of the application.

    Returns:
        ``{notes}``, oldest first.
    """
    state.project(project_id)
    project_dir = state.store.dir(project_id)
    if image is not None:
        return {"notes": notes.image_notes(project_dir, image)}
    manifest = Manifest(project_dir)
    found = notes.open_notes(project_dir, manifest.active_ids())
    names = manifest.names({n["image"] for n in found})
    return {"notes": [{**n, "name": names.get(n["image"], n["image"])} for n in found]}


@router.post("/projects/{project_id}/notes")
def post_note(project_id: int, body: NoteBody, state: AppState = STATE) -> dict[str, Any]:
    """Write a note on an image.

    Args:
        project_id: Id of the project.
        body: The image and the text.
        state: The shared state of the application.

    Returns:
        ``{note}``: the note written. HTTP 404 for an image not in the project, 400 for an empty text.
    """
    state.project(project_id)
    if not state.manifest(project_id).has(body.image):
        raise ApiError(404, "image_not_found", "This image is not in the project.")
    note = notes.add_note(state.store.dir(project_id), body.image, body.text)
    if note is None:
        raise ApiError(400, "note_empty", "A note needs a text.")
    return {"note": note}


@router.post("/projects/{project_id}/notes/{note_id}/resolve")
def post_resolve(project_id: int, note_id: int, body: ResolveBody, state: AppState = STATE) -> dict[str, Any]:
    """Resolve a note, or open it again.

    Args:
        project_id: Id of the project.
        note_id: The note.
        body: Whether it is resolved.
        state: The shared state of the application.

    Returns:
        ``{note}``: the note as it is now. HTTP 404 when there is no such note.
    """
    state.project(project_id)
    note = notes.resolve_note(state.store.dir(project_id), note_id, body.resolved)
    if note is None:
        raise ApiError(404, "note_not_found", "This note is not in the project.")
    return {"note": note}
