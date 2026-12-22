"""HTTP API of the Grad-CAM maps of a saved classification model (#959)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.training.inference import gradcam
from activelabel.training.models.store import ModelNotFound
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
URL = "/projects/{project_id}/gradcam"


class StartBody(Body):
    """Body of POST /projects/{id}/gradcam.

    Attributes:
        model: Number of the saved model.
        part: ``val`` or ``test`` of the model's dataset version.
        count: How many of its images are explained (checked by the job, which says the limit).
        pick: ``first``, ``wrong`` (only the images the model gets wrong) or ``names``.
        names: The file names of the images, for ``names``.
    """

    model: int = Field(ge=1)
    part: str = "val"
    count: int = 8
    pick: str = "first"
    names: list[str] = Field(default_factory=list, max_length=gradcam.MAX_NAMES)


@router.get(URL)
def state_of(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The state of the last maps of a project.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state (``images`` with their pictures once done).
    """
    return gradcam.state_of(state.runner, state.store.dir(state.project(project_id).id))


@router.post(URL)
def start(project_id: int, body: StartBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue the maps of a model.

    Args:
        project_id: Id of the project.
        body: The model, the part, which images and how many.
        state: The shared state of the application.

    Returns:
        The state, queued.

    Raises:
        ApiError: 400 for a model that cannot be explained, a wrong part, count or choice, or no image;
            404 for an
            unknown model; 409 while maps are being drawn.
    """
    project = state.project(project_id)
    try:
        with state.starting(project.id):  # a write of the project waits or is waited for
            return gradcam.start(
                state.runner,
                project,
                state.store.dir(project.id),
                body.model,
                body.part,
                body.count,
                body.pick,
                body.names,
            )
    except ModelNotFound:
        raise ApiError(404, "model_not_found", "This model does not exist.") from None
    except CodedError as error:
        status = 409 if error.code == "gradcam_running" else 400
        raise ApiError(status, error.code, str(error), **error.params) from None


@router.post(URL + "/cancel")
def cancel(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel the maps being drawn.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state.
    """
    project = state.project(project_id)
    return gradcam.cancel(state.runner, project.id, state.store.dir(project.id))


@router.get(URL + "/pictures/{name}")
def picture(project_id: int, name: str, state: AppState = STATE) -> FileResponse:
    """One picture of the last maps.

    Args:
        project_id: Id of the project.
        name: Its file name, as the state gives it.
        state: The shared state of the application.

    Returns:
        The JPEG picture.

    Raises:
        ApiError: 404 for a picture the maps do not have.
    """
    try:
        path = gradcam.picture(state.store.dir(state.project(project_id).id), name)
    except CodedError as error:
        raise ApiError(404, error.code, str(error)) from None
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})
