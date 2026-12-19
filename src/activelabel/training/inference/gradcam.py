"""Grad-CAM maps of a saved classification model, as a job of the global queue (#959).

The person picks a model and a part of its dataset version (validation or test); the first ``count`` images of
that part with a file are explained by ``workers/gradcam.py`` in the training environment, on the model's
``best.pt``: one picture of where the model looked for the class it predicted, and one for the class the image
is labelled with when it is another. Only the convolutional families with a target layer in the catalogue
(:mod:`activelabel.training.catalog.gradcam_layers`) are offered; the others are refused with a reason.

One set of maps per project (the last asked for); its state is ``gradcam.json`` and its pictures are in
``gradcam/``.
"""

from __future__ import annotations

import logging
import re
import tempfile
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.core.storage import now
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob
from activelabel.labels.model import load_annotations
from activelabel.training.catalog.gradcam_layers import target_layer
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.environment.processes import EXTRA_PACKAGES
from activelabel.training.environment.shell import remove_tree
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
KIND = "gradcam"
WORKER = "gradcam"
STATE_FILE = "gradcam.json"
FOLDER = "gradcam"
PARTS = ("val", "test")
MAX_COUNT = 24
FILE_NAME = re.compile(r"^[\w.-]+_(predicted|truth)\.jpg$")


def store(project_dir: Path) -> StateStore:
    """The state file of the maps of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The store of ``gradcam.json``.
    """
    return StateStore(project_dir, STATE_FILE)


def lifecycle(project_dir: Path) -> ToolJob:
    """The lifecycle of the Grad-CAM job of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(store(project_dir), WORKER, "gradcam_running")


def pictures(project_dir: Path) -> Path:
    """Folder of the pictures of the last maps.

    Args:
        project_dir: Folder of the project.

    Returns:
        The folder.
    """
    return project_dir / FOLDER


def picture(project_dir: Path, name: str) -> Path:
    """One picture of the last maps.

    Args:
        project_dir: Folder of the project.
        name: Its file name, as the state gives it.

    Returns:
        Its path.

    Raises:
        CodedError: ``gradcam_picture_missing`` for a name the maps do not have.
    """
    path = pictures(project_dir) / name
    if not FILE_NAME.match(name) or not path.is_file():
        raise CodedError("gradcam_picture_missing", "This picture does not exist.")
    return path


def explained_model(project_dir: Path, number: int) -> tuple[dict[str, Any], ModelSpec, str]:
    """The card, the catalogue entry and the target layer of a model that can be explained.

    Args:
        project_dir: Folder of the project.
        number: Number of the saved model.

    Returns:
        ``(card, catalogue entry, target layer)``.

    Raises:
        ModelNotFound: unknown model.
        CodedError: ``gradcam_not_trained`` (a public or own model: no ``best.pt`` of this project) or
            ``gradcam_unsupported`` (a family without a target layer; the ``arch`` is given).
    """
    card = ModelStore(project_dir).get(number)
    spec = get_model(str(card.get("model") or "")) if card.get("source") not in ("public", "own") else None
    if spec is None:
        raise CodedError("gradcam_not_trained", "Maps are drawn for models trained in this project.")
    layer = target_layer(spec)
    if layer is None:
        raise CodedError(
            "gradcam_unsupported",
            f"Maps are not available for {spec.arch or spec.label} models yet.",
            arch=spec.arch or spec.label,
        )
    return card, spec, layer


def items_of(project_dir: Path, config: RunConfig, part: str, count: int) -> list[dict[str, Any]]:
    """The first images of a part of the model's version, with their file and labelled class.

    Args:
        project_dir: Folder of the project.
        config: The training configuration of the model (version and fold).
        part: ``val`` or ``test``.
        count: How many images at most.

    Returns:
        ``[{"id", "path", "truth"}]``.
    """
    fold = config.fold if isinstance(config.fold, int) else None
    try:
        ids = DatasetStore(project_dir).image_ids(config.dataset, part, fold)
    except (KeyError, OSError, ValueError):
        return []
    manifest = Manifest(project_dir)
    active = {record.id: record for record in manifest.active()}
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations is not None else {}
    items = []
    for image_id in ids:
        record = active.get(image_id)
        path = manifest.file_path(record) if record is not None else None
        if path is None or not path.exists():
            continue
        truth = next((lb.label for lb in labels.get(image_id, [])), None)
        items.append({"id": image_id, "path": str(path.resolve()), "truth": truth})
        if len(items) >= count:
            break
    return items


def start(
    runner: TrainingRunner, project: Project, project_dir: Path, model: int, part: str = "val", count: int = 8
) -> dict[str, Any]:
    """Queue the maps of a model on the first images of a part of its version.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        part: ``val`` or ``test``.
        count: How many images (1 to ``MAX_COUNT``).

    Returns:
        The state, queued.

    Raises:
        ModelNotFound: unknown model.
        CodedError: a model that cannot be explained, ``gradcam_part_invalid``, ``gradcam_no_images`` or
            ``gradcam_running``.
    """
    if part not in PARTS:
        raise CodedError("gradcam_part_invalid", "Choose the validation or the test part.")
    explained_model(project_dir, model)
    folder = ModelStore(project_dir).path(model)
    config = RunConfig.from_yaml((folder / "config.yaml").read_text(encoding="utf-8"))
    total = len(items_of(project_dir, config, part, max(1, min(count, MAX_COUNT))))
    if not total:
        raise CodedError(
            "gradcam_no_images", "This part of the model's dataset version has no image.", part=part
        )
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir),
        {"model": model},
        on_cancel=partial(cancel, runner, project.id, project_dir),
    )
    return lifecycle(project_dir).start(
        runner,
        enqueue,
        model=model,
        part=part,
        count=max(1, min(count, MAX_COUNT)),
        created=now(),
        started="",
        finished="",
        error="",
        message="",
        done=0,
        total=total,
        images=[],
        unreadable=0,
    )


def state_of(runner: TrainingRunner, project_dir: Path) -> dict[str, Any]:
    """The state as the interface shows it.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.

    Returns:
        The state (``images``: the maps of the last job that finished).
    """
    return lifecycle(project_dir).state(runner)


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path) -> dict[str, Any]:
    """Cancel the maps being drawn.

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The state.
    """
    return lifecycle(project_dir).cancel(runner, project_id)


def _tell(state: StateStore, event: dict[str, Any]) -> None:
    """Keep the worker's progress and messages.

    Args:
        state: The state file.
        event: A JSON event of the worker.
    """
    if event.get("event") == "progress":
        state.update(done=event.get("step", 0), total=event.get("steps", 0))


def _say(state: StateStore, message: str) -> None:
    """Keep a message of the environment set-up (shown while it runs).

    Args:
        state: The state file.
        message: The message.
    """
    state.update(message=message)


def run(runner: TrainingRunner, project: Project, project_dir: Path, progress: Progress) -> None:
    """Body of the job: draw the maps in the training environment and keep them.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        progress: Progress handle of the job (checked for cancellation).
    """
    state = store(project_dir)
    with state.lock:
        entry = state.read()
        if entry.get("status") != QUEUED:  # cancelled while waiting
            return
        state.update(status=RUNNING, started=now())
    tmp: Path | None = None
    try:
        number = int(entry["model"])
        card, spec, layer = explained_model(project_dir, number)
        folder = ModelStore(project_dir).path(number)
        config = RunConfig.from_yaml((folder / "config.yaml").read_text(encoding="utf-8"))
        items = items_of(project_dir, config, str(entry["part"]), int(entry["count"]))
        runner.environment.ensure([*spec.packages, *EXTRA_PACKAGES], progress.check, partial(_say, state))
        progress.check()
        state.update(message="")
        runner.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix="gradcam-", dir=runner.tmp_root))
        worker_spec = {
            "checkpoint": str((folder / "best.pt").resolve()),
            "worker": "classification",
            "build": {
                "model": spec.library_name,
                "family": spec.family,
                "classes": list(card.get("classes") or []),
                "params": config.effective_params(spec),
                "start": config.start,
            },
            "classes": list(card.get("classes") or []),
            "layer": layer,
            "items": items,
            "output_dir": str(tmp / "out"),
        }
        log = project_dir / "gradcam.log"
        done = runner.run_worker(project.id, WORKER, worker_spec, tmp, log, progress, partial(_tell, state))
        progress.check()
        remove_tree(pictures(project_dir))
        (tmp / "out").replace(pictures(project_dir))
        images = list(done.get("images") or [])
        state.update(status=DONE, finished=now(), images=images, unreadable=int(done.get("unreadable") or 0))
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), message="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The Grad-CAM maps of project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), message="")
        raise RecordedFailure from exc
    finally:
        if tmp is not None:
            remove_tree(tmp)
