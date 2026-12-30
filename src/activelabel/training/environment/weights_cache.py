"""An optional cache of the pretrained weights the workers download, and the offline mode (#891).

By default every run, pre-annotation and export downloads its pretrained weights into its own temporary
folder and deletes them when it ends (:mod:`activelabel.training.environment.downloads`, #643).
Two settings change that:

* **The weights cache**, off by default for training (a choice in the settings of the workspace,
  ``settings.json``, under ``weights_cache``): the PyTorch and Hugging Face download folders of the workers
  point to ``<workspace>/training/weights-cache`` instead of the temporary folder, so the second job that
  needs a model downloads nothing. The size is shown in the settings and the cache can be cleared there. The
  embedding models of the curation (the similarity map, the text search and the zero-shot labels, #1736)
  always use it: their weights, up to hundreds of megabytes, are downloaded once per model and shared by the
  projects. So does the pre-annotation with a public model (#1809).
* **The offline mode**, ``ACTIVELABEL_OFFLINE=1`` in the environment of the server: the workers never go to
  the network (``HF_HUB_OFFLINE``, ``TRANSFORMERS_OFFLINE`` and ``YOLO_OFFLINE``) and pip installs only from a
  folder of wheels (``--no-index --find-links``): ``<workspace>/training/wheels``, or the folder in
  ``ACTIVELABEL_WHEELS``.
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

from activelabel.core.storage import TRAINING_DIR, read_json, set_enabled_setting, write_json, write_text
from activelabel.training.environment.downloads import WEIGHT_SUFFIXES
from activelabel.training.workers.hub_download import FOLDER_VAR as DOWNLOADS_VAR

SETTINGS_FILE = "settings.json"
KEY = "weights_cache"
CACHE_DIR = "weights-cache"
WHEELS_DIR = "wheels"
OFFLINE_VAR = "ACTIVELABEL_OFFLINE"
WHEELS_VAR = "ACTIVELABEL_WHEELS"
#: Written in a job's temporary folder: the weight files the cache held when the job's first process started.
BEFORE_FILE = "cache-before.json"
TRUE_VALUES = ("1", "true", "yes", "on")
#: Prefixes of the temporary folders of the jobs that always use the cache (the embeddings of the curation and
#: the public models).
SIMILARITY_PREFIX = "similarity-"
TEXT_PREFIX = "text-"
#: The pre-annotation of a public model (#1809): its weights are downloaded once per model, not at every run.
PUBLIC_PREFIX = "pub-"
ALWAYS_CACHED = (SIMILARITY_PREFIX, TEXT_PREFIX, PUBLIC_PREFIX)
#: In the cache folder: the models whose weights a finished job left there.
MODELS_FILE = "models.json"
#: In the cache folder: the parts of the torch.hub downloads cut short (``workers/hub_download.py``).
PARTS_DIR = "parts"


def cache_dir(workspace: Path) -> Path:
    """The folder of the weights cache.

    Args:
        workspace: The workspace folder.

    Returns:
        ``<workspace>/training/weights-cache`` (it may not exist).
    """
    return workspace / TRAINING_DIR / CACHE_DIR


def workspace_of(tmp: Path) -> Path:
    """The workspace of a job's temporary folder (``<workspace>/training/tmp/<job>``).

    Args:
        tmp: The temporary folder of a job.

    Returns:
        The workspace folder.
    """
    return tmp.parents[2]


def enabled(workspace: Path) -> bool:
    """Whether the weights cache is on.

    Args:
        workspace: The workspace folder.

    Returns:
        True when the settings of the workspace turned it on (it is off by default).
    """
    data = read_json(workspace / SETTINGS_FILE, {})
    entry = data.get(KEY) if isinstance(data, dict) else None
    return isinstance(entry, dict) and entry.get("enabled") is True


def set_enabled(workspace: Path, on: bool) -> None:
    """Turn the weights cache on or off (the files already in it stay).

    Args:
        workspace: The workspace folder.
        on: The new setting.
    """
    set_enabled_setting(workspace, SETTINGS_FILE, KEY, on)


def offline() -> bool:
    """Whether the server runs in offline mode (``ACTIVELABEL_OFFLINE``).

    Returns:
        True for ``1``, ``true``, ``yes`` or ``on``.
    """
    return os.environ.get(OFFLINE_VAR, "").strip().lower() in TRUE_VALUES


def wheels_dir(workspace: Path) -> Path:
    """The folder pip installs from in offline mode.

    Args:
        workspace: The workspace folder.

    Returns:
        The folder in ``ACTIVELABEL_WHEELS``, or ``<workspace>/training/wheels``.
    """
    given = os.environ.get(WHEELS_VAR, "").strip()
    return Path(given) if given else workspace / TRAINING_DIR / WHEELS_DIR


def weight_files(folder: Path) -> list[Path]:
    """The weight files under a folder.

    Args:
        folder: The folder.

    Returns:
        The files whose ending is one of :data:`activelabel.training.environment.downloads.WEIGHT_SUFFIXES`.
    """
    if not folder.is_dir():
        return []
    return sorted(p for p in folder.rglob("*") if p.is_file() and p.suffix.lower() in WEIGHT_SUFFIXES)


def size(workspace: Path) -> int:
    """The bytes the cache takes.

    Args:
        workspace: The workspace folder.

    Returns:
        The total size of its files; 0 when there is no cache.
    """
    total = 0
    for here, _dirs, names in os.walk(cache_dir(workspace)):
        for name in names:
            try:
                total += os.lstat(os.path.join(here, name)).st_size
            except OSError:
                continue
    return total


def clear(workspace: Path) -> int:
    """Delete everything in the cache.

    Args:
        workspace: The workspace folder.

    Returns:
        The bytes freed.
    """
    freed = size(workspace)
    shutil.rmtree(cache_dir(workspace), ignore_errors=True)
    return freed


def env(tmp: Path) -> dict[str, str]:
    """The variables that send the downloads of a worker to the cache, and keep it off the network offline.

    Args:
        tmp: The temporary folder of the job (``<workspace>/training/tmp/<job>``).

    Returns:
        With the cache on (always for the jobs of :data:`ALWAYS_CACHED`), ``TORCH_HOME``, ``HF_HOME``,
        ``HF_HUB_CACHE`` and the folder of the partial ``torch.hub`` downloads in the cache folder (the list
        of its weights at this moment is kept in ``tmp``, to tell later what the job added); in offline mode
        the variables that stop the libraries from going to
        the network. Empty when neither is set.
    """
    workspace = workspace_of(tmp)
    out: dict[str, str] = {}
    if enabled(workspace) or tmp.name.startswith(ALWAYS_CACHED):
        cache = cache_dir(workspace)
        out.update(
            {"TORCH_HOME": str(cache / "t"), "HF_HOME": str(cache / "h"), "HF_HUB_CACHE": str(cache / "h")}
        )
        out[DOWNLOADS_VAR] = str(cache / PARTS_DIR)  # a cut download goes on from its part (#3437)
        _remember(tmp, cache)
    if offline():
        out.update({"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "YOLO_OFFLINE": "1"})
    return out


def _remember(tmp: Path, cache: Path) -> None:
    """Write the weight files of the cache in the job's folder, once.

    Args:
        tmp: The temporary folder of the job.
        cache: The cache folder.
    """
    marker = tmp / BEFORE_FILE
    if marker.exists():
        return
    names = [p.relative_to(cache).as_posix() for p in weight_files(cache)]
    try:
        write_text(marker, json.dumps(names))
    except OSError:
        pass  # the report of the job then counts what the cache has as new: only the number is less exact


def added(tmp: Path) -> list[dict[str, Any]]:
    """The weight files a job put in the cache.

    Args:
        tmp: The temporary folder of the job.

    Returns:
        ``{name, bytes}`` per file that was not in the cache when the job started (``name`` starts with
        ``cache/``), sorted; empty when the cache was not used by the job.
    """
    marker = tmp / BEFORE_FILE
    if not marker.is_file():
        return []
    try:
        before = set(json.loads(marker.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        before = set()
    cache = cache_dir(workspace_of(tmp))
    found = []
    for path in weight_files(cache):
        relative = path.relative_to(cache).as_posix()
        if relative not in before:
            try:
                found.append({"name": f"cache/{relative}", "bytes": path.stat().st_size})
            except OSError:
                continue
    return found


def public_key(model_id: str) -> str:
    """The key under which the cache records the weights of a public model.

    Args:
        model_id: The catalog id of the public model.

    Returns:
        ``public:<id>`` (it cannot clash with the key of an embedding model).
    """
    return f"public:{model_id}"


def has_model(workspace: Path, model: str) -> bool:
    """Whether a finished job left the weights of a model (an embedding or a public one) in the cache.

    Args:
        workspace: The workspace folder.
        model: The key of the model (``public:<id>`` for a public model).

    Returns:
        True when :func:`remember_model` recorded it and the cache still holds weight files.
    """
    cache = cache_dir(workspace)
    models = read_json(cache / MODELS_FILE, [])
    return isinstance(models, list) and model in models and bool(weight_files(cache))


def remember_model(workspace: Path, model: str) -> None:
    """Record that the weights of a model are in the cache (after a job that used them ended well).

    Args:
        workspace: The workspace folder.
        model: The key of the model (an embedding model key, or ``public:<id>`` for a public model).
    """
    cache = cache_dir(workspace)
    models = read_json(cache / MODELS_FILE, [])
    models = models if isinstance(models, list) else []
    if model not in models:
        cache.mkdir(parents=True, exist_ok=True)
        write_json(cache / MODELS_FILE, sorted([*models, model]))
