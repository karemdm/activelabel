"""What is installed (FiftyOne, the training environment) and the jobs that keep the environment in use."""

from __future__ import annotations

from pathlib import Path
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


#: The last training-environment answer per environment folder, with the signature it was computed for.
_ENVIRONMENT_CACHE: dict[str, tuple[tuple[int, ...], dict[str, Any]]] = {}
#: The packages of each environment folder (None: no environment), with the signature they were read for.
_PACKAGES_CACHE: dict[str, tuple[tuple[int, ...], dict[str, str] | None]] = {}


def refuse_while_environment_in_use(state: AppState) -> None:
    """HTTP 409 ``busy_training`` (naming the job) while a job using the training environment waits or runs.

    Args:
        state: The shared state of the application.

    Raises:
        ApiError: 409 ``busy_training`` with the kind and project of the first such job.
    """
    using = [item for item in state.scheduler.snapshot()["items"] if item["kind"] in ENVIRONMENT_KINDS]
    if using:
        raise state.busy_training_error(using)


def _signature(path: Path) -> tuple[int, ...]:
    """A cheap fingerprint of the environment that changes when packages are installed or removed.

    Args:
        path: The environment folder.

    Returns:
        Modification times (ns) of the folder and of its ``site-packages`` folders (0 when missing).
    """
    folders = [path, *sorted(path.glob("Lib/site-packages")), *sorted(path.glob("lib/python*/site-packages"))]
    stamps = []
    for folder in folders:
        try:
            stamps.append(folder.stat().st_mtime_ns)
        except OSError:
            stamps.append(0)
    return tuple(stamps)


def forget_environment(path: Path) -> None:
    """Drop the cached answer of an environment (call it when the environment is removed).

    Args:
        path: The environment folder.
    """
    _ENVIRONMENT_CACHE.pop(str(path), None)
    _PACKAGES_CACHE.pop(str(path), None)


def installed_packages(path: Path, env: TrainingEnvironment) -> dict[str, str] | None:
    """The packages of the training environment, read once until it changes (#1736).

    Reading them runs Python processes, seconds each; the map asks for them every time it opens.

    Args:
        path: The environment folder.
        env: The environment.

    Returns:
        ``{distribution name: version}``, or None when the environment does not exist.
    """
    signature = _signature(path)
    cached = _PACKAGES_CACHE.get(str(path))
    if cached is not None and cached[0] == signature:
        return cached[1]
    packages = env.installed() if env.exists() else None
    _PACKAGES_CACHE[str(path)] = (signature, packages)
    return packages


def training_environment(path: Path, env: TrainingEnvironment) -> dict[str, Any]:
    """The training environment's state, computed once until the environment changes.

    Args:
        path: The environment folder.
        env: The environment.

    Returns:
        ``{exists, path, bytes, packages}``.
    """
    signature = _signature(path)
    cached = _ENVIRONMENT_CACHE.get(str(path))
    if cached is not None and cached[0] == signature:
        return cached[1]
    packages = installed_packages(path, env)
    answer = {
        "exists": packages is not None,
        "path": str(path),
        "bytes": folder_size(path) if packages is not None else 0,
        "packages": packages or {},
    }
    _ENVIRONMENT_CACHE[str(path)] = (signature, answer)
    return answer


def features_report(state: AppState) -> dict[str, Any]:
    """The optional parts and the training environment.

    Args:
        state: The shared state of the application.

    Returns:
        ``{fiftyone, training_environment}`` (see :func:`features`).
    """
    env = TrainingEnvironment(state.settings.workspace)
    return {
        "fiftyone": {
            "installed": optional.FIFTYONE,
            "version": optional.version("fiftyone"),
            "install": optional.FIFTYONE_INSTALL,
            "provides": list(optional.FIFTYONE_PROVIDES),
        },
        "training_environment": training_environment(env.path, env),
    }
