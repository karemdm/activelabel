"""HTTP API of the augmentation preview of the training dialog (#966)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import Field

from activelabel.core.errors import CodedError
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.runs import augment_preview
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError, bad_request
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


class PreviewBody(Body):
    """Body of POST /projects/{id}/training/augmentation-preview.

    Attributes:
        dataset: Number of the dataset version whose training images are used.
        model: Catalogue id of the model (its kind of task picks how labels move).
        augmentation: The augmentation level (a preset or ``custom``).
        augmentations: The techniques of ``custom``.
        seed: Seed of the random variants (another seed draws others, and maybe another image).
        image: Keep this image (the id a previous preview answered) instead of picking one.
        image_size: Input side of a classifier.
        resize: Resize policy of a classifier's input.
    """

    dataset: int
    model: str
    augmentation: str
    augmentations: list[dict[str, Any]] | None = None
    seed: int = Field(0, ge=0)
    image: str | None = None
    image_size: int | None = Field(None, ge=16, le=2048)
    resize: str | None = None


@router.post("/projects/{project_id}/training/augmentation-preview")
def augmentation_preview(project_id: int, body: PreviewBody, state: AppState = STATE) -> dict[str, Any]:
    """Random variants of a training image with the chosen augmentation, drawn by the training environment.

    Nothing is installed: without the environment (or the packages it needs) the answer says so.

    Args:
        project_id: Id of the project.
        body: The dataset version, model, augmentation and seed.
        state: The shared state of the application.

    Returns:
        ``{image, pictures, objects, skipped, techniques}`` (see ``augment_preview.preview``).

    Raises:
        ApiError: 404 for an unknown version or model; 409 ``augment_preview_env_missing`` (with ``missing``)
            without the environment; 400 for an invalid augmentation, no usable image or a failed worker.
    """
    project = state.project(project_id)
    try:
        version = DatasetStore(state.store.dir(project.id)).read(body.dataset)
    except DatasetNotFound:
        raise ApiError(
            404, "dataset_not_found", "This dataset version does not exist.", version=body.dataset
        ) from None
    model = get_model(body.model)
    if model is None:
        raise ApiError(404, "model_not_found", "This model does not exist.")
    env = TrainingEnvironment(state.settings.workspace)
    missing = env.missing(augment_preview.PACKAGES) if env.exists() else list(augment_preview.PACKAGES)
    if missing:
        raise ApiError(
            409,
            "augment_preview_env_missing",
            "The training environment is not installed: the first training installs it.",
            missing=missing,
        )
    try:
        return augment_preview.preview(
            env.python(), state.store.dir(project.id), version, model, body.model_dump()
        )
    except CodedError as error:
        raise bad_request(error) from None
