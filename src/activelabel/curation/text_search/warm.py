"""The warm worker of the texts of the text search and the zero-shot classification (#3642).

Starting Python, PyTorch, ``transformers`` and the image-text model takes most of a search on the processor
(about a minute), while encoding one text takes a fraction of a second. As click-to-segment does
(:mod:`activelabel.training.inference.sam_helper`), one worker per model is kept loaded between searches:
``embed_text.py`` with ``serve``. It is loaded in the background when the search is opened (:func:`warm`),
answers the jobs (:func:`encode`) and is stopped after :data:`~activelabel.training.inference.sam_helper.
IDLE_SECONDS` without a request, or when the server stops. When it cannot answer, the job runs the worker
once, as before.
"""

from __future__ import annotations

import logging
from functools import partial

import numpy as np

from activelabel.core.errors import CodedError
from activelabel.core.storage import TRAINING_DIR
from activelabel.training.environment import weights_cache
from activelabel.training.inference.sam_helper import Helpers, SamHelper
from activelabel.training.runs.runner import TrainingRunner

LOG = logging.getLogger(__name__)
WORKER = "embed_text"
LOG_FILE = "text_helper.log"
DEVICE = "cpu"  # as the jobs of the text search (CPU lane)
#: Its temporary folder: a name of the text jobs, so the weights come from the weights cache.
PREFIX = f"{weights_cache.TEXT_PREFIX}warm-"
#: The warm text workers of this server, by model.
TEXT_HELPERS = Helpers()


def helper(runner: TrainingRunner, backbone: str) -> SamHelper:
    """The warm worker of a model (its process starts at the first request or :func:`warm`).

    Args:
        runner: The training runner (the environment's Python, the temporary folders).
        backbone: The image-text model of the map.

    Returns:
        The helper.
    """
    spec = {"backbone": backbone, "device": DEVICE, "serve": True}
    log = runner.workspace / TRAINING_DIR / LOG_FILE
    python, script = runner.environment.python(), runner.worker_script(WORKER)
    make = partial(SamHelper, python, script, spec, runner.tmp_root, log, prefix=PREFIX)
    return TEXT_HELPERS.get(_key(runner, backbone), make)


def _key(runner: TrainingRunner, backbone: str) -> tuple[str, ...]:
    """The key of the worker of a model among :data:`TEXT_HELPERS`.

    Args:
        runner: The training runner.
        backbone: The image-text model.

    Returns:
        ``(python, script, backbone, device)``.
    """
    return (str(runner.environment.python()), str(runner.worker_script(WORKER)), backbone, DEVICE)


def ready(runner: TrainingRunner, backbone: str) -> bool:
    """Whether the worker of a model runs with the model loaded.

    Args:
        runner: The training runner.
        backbone: The image-text model.

    Returns:
        True when a request is answered without a load.
    """
    found = TEXT_HELPERS.find(_key(runner, backbone))
    return found is not None and found.ready()


def warm(runner: TrainingRunner, backbone: str) -> None:
    """Start loading the worker of a model in the background, unless it runs already.

    Args:
        runner: The training runner.
        backbone: The image-text model of the map.
    """
    helper(runner, backbone).warm()


def encode(runner: TrainingRunner, backbone: str, texts: list[str]) -> tuple[np.ndarray, float, float] | None:
    """The embeddings of some texts from the warm worker of the model.

    Args:
        runner: The training runner.
        backbone: The image-text model of the map.
        texts: The texts.

    Returns:
        ``(vectors, scale, bias)``, one row per text; None when the worker could not answer (the job then
        runs the worker once).
    """
    try:
        reply = helper(runner, backbone).request("encode", texts=texts)
    except (CodedError, OSError) as exc:  # it did not start (no environment) or stopped
        LOG.info("text search: the warm worker did not answer: %s", exc)
        return None
    if "error" in reply:
        LOG.info("text search: the warm worker refused the texts: %s", reply.get("message"))
        return None
    vectors = np.asarray(reply["vectors"], dtype=np.float32)
    return vectors, float(reply.get("scale", 1.0)), float(reply.get("bias", 0.0))
