"""HTTP API of click-to-segment with SAM (#1665): prepare the images, decode a prompt, outline a mask.

The annotator asks ``GET /projects/{id}/sam`` what each model needs, then ``POST .../sam/prepare`` for the
image on screen and the next ones (the encoder runs in a job of the global queue; the first time, the answer
is 409 ``sam_consent_required`` with the size and license of the weights and the packages to install, until
the person confirms), ``POST .../sam/decode`` for each click and ``POST .../sam/outline`` for the polygons of
the chosen mask. ``POST .../sam/warm`` starts loading the decoder when the annotator opens (weights already on
disk only, #3411); ``POST /api/sam/close`` stops the warm workers when the annotator closes.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.labels.tasks import Task
from activelabel.training.environment import devices
from activelabel.training.inference import sam_click, sam_outline
from activelabel.training.inference.sam_helper import HELPERS
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state
from activelabel.workspace.projects import Project

router = APIRouter(prefix="/api")
STATE = Depends(get_state)
WARM_WAIT = 30.0  # the longest wait of a warm request, in seconds


class ModelBody(Body):
    """The model and device of a request.

    Attributes:
        model: A key of ``sam_click.MODELS``.
        device: Where the network runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).
    """

    model: str = sam_click.DEFAULT
    device: str = "auto"


class WarmBody(ModelBody):
    """Body of POST /projects/{id}/sam/warm.

    Attributes:
        wait: How long the answer may wait for the load to end, in seconds (0 answers at once, #3496).
    """

    wait: float = Field(0.0, ge=0, le=WARM_WAIT)


class PrepareBody(ModelBody):
    """Body of POST /projects/{id}/sam/prepare.

    Attributes:
        images: The images to encode, the one on screen first.
        consent: The person confirmed the download of the weights and the packages.
    """

    images: list[str] = Field(min_length=1, max_length=50)
    consent: bool = False


class DecodeBody(ModelBody):
    """Body of POST /projects/{id}/sam/decode.

    Attributes:
        image: The image, prepared.
        points: ``[[x, y, label]]`` relative to the image, label 1 inside the object and 0 outside.
        box: ``[x0, y0, x1, y1]`` relative, or null.
        multimask: Three candidates of different extent instead of one; null asks for three with one or two
            prompts and for one past them (#3386).
    """

    image: str
    points: list[list[float]] = Field(default_factory=list, max_length=64)
    box: list[float] | None = Field(None, min_length=4, max_length=4)
    multimask: bool | None = None


class OutlineBody(Body):
    """Body of POST /projects/{id}/sam/outline.

    Attributes:
        mask: The run-length mask of a candidate (``{"size": [h, w], "counts": [...]}``).
        simplify: Tolerance of the simplification, as a share of the perimeter of each object's outline.
    """

    mask: dict[str, Any]
    simplify: float = Field(sam_outline.SIMPLIFY, ge=0, le=0.05)


def _segmentation(state: AppState, project_id: int) -> Project:
    """The project, which must be a segmentation project.

    Args:
        state: The shared state of the application.
        project_id: Id of the project.

    Returns:
        The project.

    Raises:
        ApiError: 400 ``sam_needs_segmentation`` for a project of another type.
    """
    project = state.project(project_id)
    if project.task is not Task.SEGMENTATION:
        raise ApiError(
            400, "sam_needs_segmentation", "Click-to-segment works in a segmentation project only."
        )
    return project


def _model_and_device(state: AppState, body: ModelBody) -> tuple[sam_click.ClickModel, str]:
    """The model and the device of a request, checked.

    Args:
        state: The shared state of the application.
        body: The request.

    Returns:
        The model and the device.

    Raises:
        ApiError: 400 ``sam_model_unknown`` and 400 for a device this computer does not have.
    """
    try:
        return sam_click.get_model(body.model), devices.check_here(body.device, state.settings.workspace)
    except (devices.DeviceError, CodedError) as exc:
        raise bad_request(exc) from None


@router.get("/projects/{project_id}/sam")
def overview(project_id: int, state: AppState = STATE) -> dict[str, Any]:
    """The models of click-to-segment, what each one needs, the devices and the last prepare job.

    Args:
        project_id: Id of the project.
        state: The shared state of the application.

    Returns:
        ``{models: [{key, label, licence, size_mb, weights_mb, packages}], default_model, devices, job}``:
        ``weights_mb`` 0 when the weights are there, ``packages`` the ones the training environment lacks.
    """
    _segmentation(state, project_id)
    workspace = state.settings.workspace
    models = [
        {"key": m.key, "label": m.label, "size_mb": m.size_mb, **sam_click.needs(state.runner, workspace, m)}
        for m in sam_click.MODELS
    ]
    return {
        "models": models,
        "default_model": sam_click.DEFAULT,
        "devices": devices.available(state.runner.environment),
        "job": sam_click.current(state.runner, state.store.dir(project_id)),
    }


@router.post("/projects/{project_id}/sam/warm")
def warm(project_id: int, body: WarmBody, state: AppState = STATE) -> dict[str, Any]:
    """Start loading the decoder in the background when its weights are on disk (#3411).

    With ``wait`` the answer comes when the load ends or after that many seconds, so the annotator asks a few
    times instead of every second and a half (#3496).

    Args:
        project_id: Id of the project.
        body: The model, the device and how long to wait.
        state: The shared state of the application.

    Returns:
        ``{loaded, loading}``: a click is answered without a network to load already, or the decoder is
        loading now (both False while the weights are not downloaded).
    """
    _segmentation(state, project_id)
    model, device = _model_and_device(state, body)
    return sam_click.preload(state.runner, state.settings.workspace, model, device, wait=body.wait)


@router.post("/projects/{project_id}/sam/prepare")
def prepare(project_id: int, body: PrepareBody, state: AppState = STATE) -> dict[str, Any]:
    """Queue the encoding of the images not prepared yet.

    Args:
        project_id: Id of the project.
        body: The images, the model, the device and the consent.
        state: The shared state of the application.

    Returns:
        ``{ready: {image: bool}, job, loaded}``.

    Raises:
        ApiError: 409 ``sam_consent_required`` (with ``weights_mb``, ``licence`` and ``packages``) while
            something must be downloaded or installed and the person did not confirm it.
    """
    project = _segmentation(state, project_id)
    model, device = _model_and_device(state, body)
    workspace = state.settings.workspace
    project_dir = state.store.dir(project_id)
    ready = sam_click.settled(state.runner, project_dir, workspace, model, project_id, body.images)
    needs = {} if ready or body.consent else sam_click.needs(state.runner, workspace, model)
    if needs.get("weights_mb") or needs.get("packages"):
        raise ApiError(
            409,
            "sam_consent_required",
            "Confirm the download first.",
            model=model.label,
            weights_mb=needs["weights_mb"],
            licence=needs["licence"],
            packages=needs["packages"],
        )
    return sam_click.prepare(state.runner, project, project_dir, workspace, body.images, model, device)


@router.post("/projects/{project_id}/sam/decode")
def decode(project_id: int, body: DecodeBody, state: AppState = STATE) -> dict[str, Any]:
    """The candidate masks of a prompt on a prepared image.

    Args:
        project_id: Id of the project.
        body: The image, the points and the box.
        state: The shared state of the application.

    Returns:
        ``{candidates: [{mask, score, area}], best, seconds}``, smallest first; ``best`` the index of the
        highest score.

    Raises:
        ApiError: 409 ``sam_not_prepared`` before the image is encoded, 400 for a prompt the network refuses
            and 503 ``sam_unavailable`` when the worker cannot run.
    """
    _segmentation(state, project_id)
    model, device = _model_and_device(state, body)
    try:
        return sam_click.decode(
            state.runner,
            state.settings.workspace,
            project_id,
            body.image,
            model,
            device,
            {"points": body.points, "box": body.box, "multimask": body.multimask},
        )
    except CodedError as exc:
        status = {"sam_not_prepared": 409, "sam_unavailable": 503}.get(exc.code, 400)
        raise ApiError(status, exc.code, str(exc), **exc.params) from None


@router.post("/projects/{project_id}/sam/outline")
def outline(project_id: int, body: OutlineBody, state: AppState = STATE) -> dict[str, Any]:
    """The polygons of a mask: one object per separate part, with its holes.

    Args:
        project_id: Id of the project.
        body: The mask and the simplification.
        state: The shared state of the application.

    Returns:
        ``{objects: [{polygons, holes, bbox, area}]}``, largest first.

    Raises:
        ApiError: 400 ``sam_bad_mask`` for a mask that is not a run-length mask.
    """
    _segmentation(state, project_id)
    try:
        return {"objects": sam_outline.rle_objects(body.mask, body.simplify)}
    except ValueError as exc:
        raise ApiError(400, "sam_bad_mask", str(exc)) from None


@router.post("/sam/close")
def close() -> dict[str, Any]:
    """Stop the warm workers (the annotator closed).

    Returns:
        ``{stopped}``: how many workers were running.
    """
    return {"stopped": HELPERS.close()}
