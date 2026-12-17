"""What is installed (FiftyOne, the training environment) and the jobs that keep the environment in use."""

from __future__ import annotations

from typing import Any

from activelabel.core import optional
from activelabel.curation.similarity.job import KIND as SIMILARITY_KIND
from activelabel.curation.text_search.job import SEARCH, ZERO_SHOT
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.inference.box_masks import KIND as BOX_MASKS_KIND
from activelabel.training.runs.spec import RUNNER_KINDS
from activelabel.training.storage import folder_size
from activelabel.web.core.state import AppState

#: Kinds of job that use the training environment (it cannot be removed while one waits or runs).
ENVIRONMENT_KINDS = (*RUNNER_KINDS, SIMILARITY_KIND, SEARCH, ZERO_SHOT, BOX_MASKS_KIND)


def features_report(state: AppState) -> dict[str, Any]:
    """The optional parts and the training environment.

    Args:
        state: The shared state of the application.

    Returns:
        ``{fiftyone, training_environment}`` (see :func:`features`).
    """
    env = TrainingEnvironment(state.settings.workspace)
    exists = env.exists()
    return {
        "fiftyone": {
            "installed": optional.FIFTYONE,
            "version": optional.version("fiftyone"),
            "install": optional.FIFTYONE_INSTALL,
            "provides": list(optional.FIFTYONE_PROVIDES),
        },
        "training_environment": {
            "exists": exists,
            "path": str(env.path),
            "bytes": folder_size(env.path) if exists else 0,
            "packages": env.installed() if exists else {},
        },
    }
