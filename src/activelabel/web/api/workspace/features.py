"""What is installed and how much space it takes, with the removal of the training environment (#218).

docs/DEVELOPMENT.md, *Light install*: the core always; FiftyOne as the ``fiftyone`` extra; the packages of
training and pre-annotation in the separate training environment, installed on first use.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.environment.shell import remove_tree
from activelabel.web.core.api_common import Body
from activelabel.web.core.errors import ApiError
from activelabel.web.core.features_report import (
    features_report,
    forget_environment,
    refuse_leftover,
    refuse_while_environment_in_use,
    stop_warm_workers,
)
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
        size_pending, packages}}``: ``install`` is the command that adds FiftyOne; ``provides`` the features
        it brings; ``bytes`` is None while the size is measured in the background (``size_pending``), so
        the page asks again.
    """
    return features_report(state)


class RemoveEnvironment(Body):
    """Body of DELETE /training/environment."""

    confirm: bool = False


@router.delete("/training/environment")
def remove_environment(body: RemoveEnvironment | None = None, state: AppState = STATE) -> dict[str, Any]:
    """Remove the training environment (its packages are installed again by the next run that needs them).

    Args:
        body: ``{"confirm": true}``; without it (also without a body) 400 ``confirm_required``.
        state: The shared state of the application.

    Returns:
        What is installed afterwards (as :func:`features`).

    Raises:
        ApiError: 404 ``environment_not_found``, before anything else; 400 ``confirm_required`` without the
            confirmation (also without a body); 409 ``busy_training`` while a training
            run, pre-annotation, export or similarity map waits or runs; 409 ``environment_in_use`` when part
            of the folder stays on disk (the warm workers of click-to-segment and text search stop first).
    """
    path = TrainingEnvironment(state.settings.workspace).path
    if not path.exists():  # 404 before 400: an environment that is not there needs no confirmation
        raise ApiError(404, "environment_not_found", "The training environment does not exist.")
    if not (body and body.confirm):
        raise ApiError(400, "confirm_required", "Confirm the removal of the training environment.")
    refuse_while_environment_in_use(state)
    stop_warm_workers()  # their Python would keep files of the environment open (#3862)
    remove_tree(path)
    forget_environment(path)
    refuse_leftover(path, "environment_in_use")
    return features_report(state)
