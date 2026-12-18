"""What is installed and how much space it takes, with the removal of the training environment (#218).

docs/DEVELOPMENT.md, *Light install*: the core always; FiftyOne as the ``fiftyone`` extra; the packages of
training and pre-annotation in the separate training environment, installed on first use.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.environment.shell import remove_tree
from activelabel.web.core.errors import ApiError
from activelabel.web.core.features_report import ENVIRONMENT_KINDS, features_report, forget_environment
from activelabel.web.core.state import AppState, get_state

router = APIRouter(prefix="/api")
STATE = Depends(get_state)


@router.get("/features")
def features(state: AppState = STATE) -> dict[str, Any]:
    """What is installed: FiftyOne (an extra of the Python package) and the training environment.

    Args:
        state: The shared state of the application.

    Returns:
        ``{fiftyone: {installed, version, install, provides}, training_environment: {exists, path, bytes,
        packages}}``: ``install`` is the command that adds FiftyOne; ``provides`` the features it brings.
    """
    return features_report(state)


class RemoveEnvironment(BaseModel):
    """Body of DELETE /training/environment."""

    confirm: bool = False


@router.delete("/training/environment")
def remove_environment(body: RemoveEnvironment, state: AppState = STATE) -> dict[str, Any]:
    """Remove the training environment (its packages are installed again by the next run that needs them).

    Args:
        body: ``{"confirm": true}``.
        state: The shared state of the application.

    Returns:
        What is installed afterwards (as :func:`features`).

    Raises:
        ApiError: 400 ``confirm_required`` without the confirmation; 409 ``busy_training`` while a training
            run, pre-annotation, export or similarity map waits or runs.
    """
    if not body.confirm:
        raise ApiError(400, "confirm_required", "Confirm the removal of the training environment.")
    items = state.scheduler.snapshot()["items"]
    if any(item["kind"] in ENVIRONMENT_KINDS for item in items):
        raise ApiError(
            409,
            "busy_training",
            "Wait for the training, export or pre-annotation of this project to finish, or cancel it.",
        )
    path = TrainingEnvironment(state.settings.workspace).path
    remove_tree(path)
    forget_environment(path)
    return features_report(state)
