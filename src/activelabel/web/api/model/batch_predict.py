"""HTTP API of the prediction of a batch of images with a saved model, as a CSV (#970)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.i18n import pick_language
from activelabel.training.environment import devices
from activelabel.training.environment.processes import RunnerError
from activelabel.training.inference import batch_predict
from activelabel.training.models.store import ModelNotFound
from activelabel.web.core.api_common import UPLOADS, Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.pages import LANG_COOKIE
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
URL = "/projects/{project_id}/batch-predict"


class StartBody(Body):
    """Body of POST /projects/{id}/batch-predict.

    Attributes:
        model: Number of the saved model.
        confidence: Lowest confidence of an object kept (the model's suggestion when not given).
        device: Where the model runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).
    """

    model: int = Field(ge=1)
    confidence: float | None = Field(None, gt=0, le=1)
    device: str = "auto"


@router.get(URL)
def state_of(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Where the batch stands: images waiting, the job, and whether a CSV can be downloaded.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state (see ``batch_predict.state_of``).
    """
    return batch_predict.state_of(state.runner, state.store.dir(state.project(project_id).id))


@router.post(URL + "/files")
def add_files(project_id: int, files: UPLOADS, state: AppState = STATE) -> dict[str, Any]:
    """Add uploaded images or ``.zip`` archives to the batch (they are not added to the project).

    Args:
        project_id: Id of the project.
        files: The uploaded files (the interface sends them in chunks).
        state: The shared state of the application.

    Returns:
        ``{files, rejected}``.

    Raises:
        ApiError: 409 while a batch is queued or running.
    """
    project_dir = state.store.dir(state.project(project_id).id)
    try:
        return batch_predict.add_files(
            project_dir, state.runner, [(f.filename or "image", f.file) for f in files]
        )
    except CodedError as error:
        raise ApiError(409, error.code, str(error)) from None


@router.post(URL)
def start(project_id: int, body: StartBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue the prediction of the uploaded images.

    Args:
        project_id: Id of the project.
        body: The model, the confidence and the device.
        state: The shared state of the application.

    Returns:
        The state, queued.

    Raises:
        ApiError: 400 for no images, a wrong option or device, or a model that cannot predict here;
            404 for an unknown model; 409 while a batch runs.
    """
    project = state.project(project_id)
    try:
        device = devices.check_here(body.device, state.settings.workspace)
    except devices.DeviceError as error:
        raise bad_request(error) from None
    try:
        with state.starting(project.id):  # a write of the project waits or is waited for
            return batch_predict.start(
                state.runner, project, state.store.dir(project.id), body.model, body.confidence, device
            )
    except ModelNotFound:
        raise ApiError(404, "model_not_found", "This model does not exist.") from None
    except RunnerError as error:
        raise ApiError(
            400, error.code or "batch_prediction_model_unusable", str(error), **error.params
        ) from None
    except CodedError as error:
        status = 409 if error.code == "batch_prediction_running" else 400
        raise ApiError(status, error.code, str(error), **error.params) from None


@router.post(URL + "/cancel")
def cancel(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Cancel the batch (its images are deleted).

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state.
    """
    project = state.project(project_id)
    return batch_predict.cancel(state.runner, project.id, state.store.dir(project.id))


@router.delete(URL)
def discard(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """Delete the images waiting and the last result.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        The state, empty.

    Raises:
        ApiError: 409 while a batch runs.
    """
    project_dir = state.store.dir(state.project(project_id).id)
    try:
        return batch_predict.discard(project_dir, state.runner)
    except CodedError as error:
        raise ApiError(409, error.code, str(error)) from None


@router.get(URL + "/csv")
def csv(project_id: int, request: Request, lang: str | None = None, state: AppState = STATE) -> Response:
    """The CSV of the last batch (pt: ``;`` and decimal comma; en: ``,``; both UTF-8 with a BOM).

    Args:
        project_id: Id of the project.
        request: The request (its language cookie and header).
        lang: ``pt`` or ``en``; the interface language when not given.
        state: The shared state of the application.

    Returns:
        The CSV file.

    Raises:
        ApiError: 404 when no batch finished.
    """
    project_dir = state.store.dir(state.project(project_id).id)
    language = pick_language(lang, request.cookies.get(LANG_COOKIE), request.headers.get("accept-language"))
    try:
        content = batch_predict.csv_bytes(project_dir, language)
    except CodedError as error:
        raise ApiError(404, error.code, str(error)) from None
    return Response(
        content,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="predictions-{project_id}.csv"'},
    )
