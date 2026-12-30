"""What is installed (FiftyOne, the training environment) and the jobs that keep the environment in use."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

from activelabel.core import optional
from activelabel.curation.similarity.job import KIND as SIMILARITY_KIND
from activelabel.curation.text_search.job import SEARCH, ZERO_SHOT
from activelabel.curation.text_search.warm import TEXT_HELPERS
from activelabel.training.environment.packages import GpuInfo
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.inference.box_masks import KIND as BOX_MASKS_KIND
from activelabel.training.inference.sam_click import KIND as SAM_KIND
from activelabel.training.inference.sam_helper import HELPERS
from activelabel.training.runs.spec import RUNNER_KINDS
from activelabel.training.storage import folder_size
from activelabel.web.core.errors import ApiError
from activelabel.web.core.state import AppState

#: Kinds of job that use the training environment (it cannot be removed while one waits or runs).
ENVIRONMENT_KINDS = (*RUNNER_KINDS, SIMILARITY_KIND, SEARCH, ZERO_SHOT, BOX_MASKS_KIND, SAM_KIND)


#: The measured size of each environment folder, with the signature it was measured for.
_SIZE_CACHE: dict[str, tuple[tuple[int, ...], int]] = {}
#: The environment folders whose size is being measured now (one thread each).
_MEASURING: set[str] = set()
_SIZE_LOCK = threading.Lock()
#: How long the GPUs of this computer are remembered (``nvidia-smi`` is run three times to read them).
GPU_SECONDS = 60.0
#: The GPU and the number of GPUs read last for each workspace's environment, with the time they were read.
_GPU_CACHE: dict[str, tuple[float, GpuInfo | None, int]] = {}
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


def stop_warm_workers() -> int:
    """Stop the warm workers that run on the training environment: click-to-segment and the text search.

    They are not jobs of the queue, so :func:`refuse_while_environment_in_use` does not see them; on Windows
    their Python keeps files of the environment (and of the cached weights) open while they run (#3862).

    Returns:
        How many workers were running.
    """
    return HELPERS.close() + TEXT_HELPERS.close()


#: What :func:`refuse_leftover` names, by the code of its error.
LEFTOVERS = {
    "environment_in_use": "The training environment",
    "weights_cache_in_use": "The cache of weights",
}


def refuse_leftover(path: Path, code: str) -> None:
    """HTTP 409 when a folder that was just removed is still on disk (a file of it is open elsewhere).

    Args:
        path: The folder removed.
        code: A key of :data:`LEFTOVERS`.

    Raises:
        ApiError: 409 ``code`` with the ``path`` left.
    """
    if path.exists():
        raise ApiError(
            409,
            code,
            f"{LEFTOVERS[code]} was not removed whole: another program still uses its files ({path}). "
            "Close that program, or restart ActiveLabel, then remove it again.",
            path=str(path),
        )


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
    with _SIZE_LOCK:
        _SIZE_CACHE.pop(str(path), None)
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


def machine_gpus(env: TrainingEnvironment) -> tuple[GpuInfo | None, int]:
    """The GPU and the number of GPUs of this computer, read again at most once a minute.

    Args:
        env: The training environment (it runs ``nvidia-smi``).

    Returns:
        ``(gpu, count)``: the first NVIDIA GPU (None without one) and how many there are.
    """
    cached = _GPU_CACHE.get(str(env.path))
    if cached is not None and time.monotonic() - cached[0] < GPU_SECONDS:
        return cached[1], cached[2]
    gpu, count = env.gpu(), env.gpu_count()
    _GPU_CACHE[str(env.path)] = (time.monotonic(), gpu, count)
    return gpu, count


def forget_gpus() -> None:
    """Drop the remembered GPUs (the next read asks ``nvidia-smi`` again).

    A test hook, on purpose: the application lets the cache expire by itself (``GPU_SECONDS``), and the tests
    that fake another machine in the same minute need the read to happen again.
    """
    _GPU_CACHE.clear()


def warm_up(workspace: Path) -> None:
    """Read the GPUs and the packages of the training environment now, so the first screen that asks is quick.

    Reading them starts ``nvidia-smi`` and the Python of the environment, which takes seconds the first time
    (#1929); the server does it in the background when it starts.

    Args:
        workspace: The workspace folder.
    """
    env = TrainingEnvironment(workspace)
    machine_gpus(env)
    installed_packages(env.path, env)


def _measure(path: Path, signature: tuple[int, ...]) -> None:
    """Measure the environment folder (the body of the thread of :func:`environment_bytes`).

    Args:
        path: The environment folder.
        signature: The fingerprint of the folder when the measuring started.
    """
    try:
        size = folder_size(path)
        with _SIZE_LOCK:
            _SIZE_CACHE[str(path)] = (signature, size)
    finally:
        with _SIZE_LOCK:
            _MEASURING.discard(str(path))


def environment_bytes(path: Path) -> int | None:
    """The disk the environment takes, measured in the background (#1829).

    Walking a folder of tens of thousands of files takes seconds, and the Settings page must not wait for it.

    Args:
        path: The environment folder.

    Returns:
        The size when it was measured for the folder as it is now; None while it is being measured (the
        first call starts it, and the next ones find it).
    """
    signature = _signature(path)
    key = str(path)
    with _SIZE_LOCK:
        cached = _SIZE_CACHE.get(key)
        if cached is not None and cached[0] == signature:
            return cached[1]
        if key not in _MEASURING:
            _MEASURING.add(key)
            threading.Thread(target=_measure, args=(path, signature), daemon=True).start()
    return None


def training_environment(path: Path, env: TrainingEnvironment) -> dict[str, Any]:
    """The training environment's state; its size is measured in the background.

    Args:
        path: The environment folder.
        env: The environment.

    Returns:
        ``{exists, path, bytes, size_pending, packages}``: ``bytes`` is None and ``size_pending`` true while
        the size is being measured.
    """
    packages = installed_packages(path, env)
    size = environment_bytes(path) if packages is not None else 0
    return {
        "exists": packages is not None,
        "path": str(path),
        "bytes": size,
        "size_pending": size is None,
        "packages": packages or {},
    }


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
