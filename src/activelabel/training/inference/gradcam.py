"""Grad-CAM maps of a saved classification model, as a job of the global queue, CPU lane (#959).

The person picks a model, a part of its dataset version (validation or test) and which of its images: the
first ones, only those the model gets wrong, or images named one by one. At most ``count`` images with a
file are explained by ``workers/gradcam.py`` in the training environment, on the model's
``best.pt``: one picture of where the model looked for the class it predicted, and one for the class the image
is labeled with when it is another. Only the convolutional families with a target layer in the catalog
(:mod:`activelabel.training.catalog.gradcam_layers`) are offered; the others are refused with a reason.

One set of maps per project (the last asked for); its state is ``gradcam.json`` and its pictures are in
``gradcam/``. Deleting the model the maps belong to deletes them (:func:`forget`); deleting an image takes
its pictures out of them (:func:`forget_images`).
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
from activelabel.core.storage import RUN_CONFIG_FILE, now
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, failure_fields
from activelabel.jobs.scheduler import CPU
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob, cancel_tool, tell_message, tool_state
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
#: Which images of the part: the first ones, only the wrong ones, or the ones named.
PICKS = ("first", "wrong", "names")
MAX_COUNT = 24
MAX_NAMES = 200
FILE_NAME = re.compile(r"^[\w.-]+_(predicted|truth)\.jpg$")


#: The state file of the maps of a project.
store = partial(StateStore, file_name=STATE_FILE)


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
    """The card, the catalog entry and the target layer of a model that can be explained.

    Args:
        project_dir: Folder of the project.
        number: Number of the saved model.

    Returns:
        ``(card, catalogue entry, target layer)``.

    Raises:
        ModelNotFound: unknown model.
        CodedError: ``gradcam_not_trained`` (a public or own model: no ``best.pt`` of this project),
            ``gradcam_classification_only`` (a model of another task kind, such as regression) or
            ``gradcam_unsupported`` (a classifier family without a target layer; the ``arch`` is given).
    """
    card = ModelStore(project_dir).get(number)
    spec = get_model(str(card.get("model") or "")) if card.get("source") not in ("public", "own") else None
    if spec is None:
        raise CodedError("gradcam_not_trained", "Maps are drawn for models trained in this project.")
    if spec.task_kind != "classification":
        raise CodedError("gradcam_classification_only", "Maps are drawn only for classification models.")
    layer = target_layer(spec)
    if layer is None:
        raise CodedError(
            "gradcam_unsupported",
            f"Maps are not available for {spec.arch or spec.label} models yet.",
            arch=spec.arch or spec.label,
        )
    return card, spec, layer


def explains(card: dict[str, Any]) -> bool:
    """Whether the maps of a saved model can be drawn (the screen offers them only then).

    Args:
        card: The model's card.

    Returns:
        True for a classifier trained in this project whose family has a target layer.
    """
    if card.get("source") in ("public", "own"):
        return False
    spec = get_model(str(card.get("model") or ""))
    return spec is not None and target_layer(spec) is not None


def items_of(
    project_dir: Path, config: RunConfig, part: str, count: int | None, names: set[str] | None = None
) -> list[dict[str, Any]]:
    """The images of a part of the model's version, in its order, with their file and labeled class.

    Args:
        project_dir: Folder of the project.
        config: The training configuration of the model (version and fold).
        part: ``val`` or ``test``.
        count: How many images at most; None for all of them.
        names: Only the images with one of these file names (lower case, with or without their folder);
            None for any image.

    Returns:
        ``[{"id", "name", "path", "truth"}]``.

    Raises:
        CodedError: ``gradcam_version_deleted`` when the model's version was deleted before its parts were
            kept (a deleted version's parts are read from ``datasets/deleted/``, #1827).
    """
    fold = config.fold if isinstance(config.fold, int) else None
    try:
        ids = DatasetStore(project_dir).kept_image_ids(config.dataset, part, fold)
    except DatasetNotFound:
        raise CodedError(
            "gradcam_version_deleted",
            f"The data split version {config.dataset} of this model was deleted: its images are not known.",
            version=config.dataset,
        ) from None
    except (OSError, ValueError):
        return []
    manifest = Manifest(project_dir)
    active = {record.id: record for record in manifest.active()}
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations is not None else {}
    items = []
    for image_id in ids:
        record = active.get(image_id)
        if record is None or (names is not None and not keys_of(record.name) & names):
            continue
        path = manifest.file_path(record)
        if path is None or not path.exists():
            continue
        truth = next((lb.label for lb in labels.get(image_id, [])), None)
        items.append({"id": image_id, "name": record.name, "path": str(path.resolve()), "truth": truth})
        if count is not None and len(items) >= count:
            break
    return items


def keys_of(name: str) -> set[str]:
    """The names an image answers to: its name in the project and its file name without the folder.

    Args:
        name: The image's name (``folder/file.jpg`` for an image imported in a folder).

    Returns:
        Both, in lower case.
    """
    lower = name.lower()
    return {lower, lower.rsplit("/", 1)[-1]}


def wanted_names(names: list[str] | tuple[str, ...]) -> set[str]:
    """The file names asked for, cleaned up (blank ones dropped, case ignored).

    Args:
        names: The names as typed.

    Returns:
        The names, in lower case.
    """
    return {name.strip().lower() for name in names if name.strip()}


def chosen_items(
    project_dir: Path, config: RunConfig, part: str, pick: str, count: int, names: set[str]
) -> list[dict[str, Any]]:
    """The images the worker reads for a choice.

    Args:
        project_dir: Folder of the project.
        config: The training configuration of the model.
        part: ``val`` or ``test``.
        pick: One of :data:`PICKS`.
        count: How many images get maps (1 to ``MAX_COUNT``).
        names: The file names asked for (``names`` pick).

    Returns:
        The first ``count`` images; every image of the part for ``wrong`` (the worker keeps the first
        ``count`` the model gets wrong); the named ones for ``names``.

    Raises:
        CodedError: ``gradcam_version_deleted`` (see :func:`items_of`).
    """
    if pick == "wrong":
        return items_of(project_dir, config, part, None)
    if pick == "names":
        return items_of(project_dir, config, part, count, names)
    return items_of(project_dir, config, part, count)


def start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    model: int,
    part: str = "val",
    count: int = 8,
    pick: str = "first",
    names: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """Queue the maps of a model on images of a part of its version.

    Args:
        runner: The training runner.
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model.
        part: ``val`` or ``test``.
        count: How many images get maps (1 to ``MAX_COUNT``).
        pick: Which images (one of :data:`PICKS`).
        names: The file names of the images, for the ``names`` pick.

    Returns:
        The state, queued (``missing``: the names asked for that the part does not have).

    Raises:
        ModelNotFound: unknown model.
        CodedError: a model that cannot be explained, ``gradcam_part_invalid``, ``gradcam_count_invalid``,
            ``gradcam_pick_invalid``, ``gradcam_no_names``, ``gradcam_names_not_found``,
            ``gradcam_no_images``, ``gradcam_version_deleted`` or ``gradcam_running``.
    """
    if part not in PARTS:
        raise CodedError("gradcam_part_invalid", "Choose the validation or the test part.")
    if not 1 <= count <= MAX_COUNT:
        raise CodedError("gradcam_count_invalid", f"Choose 1 to {MAX_COUNT} images.", max=MAX_COUNT)
    if pick not in PICKS:
        raise CodedError("gradcam_pick_invalid", "Choose the first images, the wrong ones or named images.")
    asked = wanted_names(names)
    if pick == "names" and not asked:
        raise CodedError("gradcam_no_names", "Type the file names of the images.")
    explained_model(project_dir, model)
    folder = ModelStore(project_dir).path(model)
    config = RunConfig.from_yaml((folder / RUN_CONFIG_FILE).read_text(encoding="utf-8"))
    items = chosen_items(project_dir, config, part, pick, count, asked)
    if not items and pick == "names":
        raise CodedError("gradcam_names_not_found", "No image of this part has these names.", part=part)
    if not items:
        raise CodedError(
            "gradcam_no_images", "This part of the model's dataset version has no image.", part=part
        )
    found: set[str] = set().union(*(keys_of(str(item["name"])) for item in items))
    missing = sorted(name for name in asked if name not in found) if pick == "names" else []
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir),
        {"model": model},
        device=CPU,  # the worker computes on the CPU: in a GPU lane it would wait for the trainings there
        on_cancel=partial(cancel, runner, project.id, project_dir),
    )
    return lifecycle(project_dir).start(
        runner,
        enqueue,
        model=model,
        part=part,
        count=count,
        pick=pick,
        names=sorted(asked) if pick == "names" else [],
        missing=missing,
        created=now(),
        started="",
        finished="",
        error="",
        message="",
        done=0,
        total=len(items),
        images=[],
        unreadable=0,
    )


#: The state as the interface shows it.
state_of = partial(tool_state, lifecycle)


#: Cancel the maps being drawn.
cancel = partial(cancel_tool, lifecycle)


def forget(project_dir: Path, model: int) -> bool:
    """Delete the maps of a model that is deleted (the maps of another model stay).

    Args:
        project_dir: Folder of the project.
        model: Number of the deleted model.

    Returns:
        True when the maps were the model's and are gone.
    """
    state = store(project_dir)
    with state.lock:
        if state.read().get("model") != model:
            return False
        remove_tree(pictures(project_dir))
        state.path.unlink(missing_ok=True)
        (project_dir / "gradcam.log").unlink(missing_ok=True)
    return True


def forget_images(project_dir: Path, image_ids: list[str]) -> int:
    """Take the maps of deleted images out of the last maps: their entries and their pictures.

    Args:
        project_dir: Folder of the project.
        image_ids: The images that were deleted for good.

    Returns:
        How many images lost their maps.
    """
    state = store(project_dir)
    gone = set(image_ids)
    with state.lock:
        images = state.read().get("images") or []
        dropped = [i for i in images if i.get("id") in gone]
        if not dropped:
            return 0
        state.update(images=[i for i in images if i.get("id") not in gone])
        for item in dropped:
            for name in set((item.get("files") or {}).values()):
                if FILE_NAME.match(
                    str(name)
                ):  # the name comes from our own file, but never leaves the folder
                    (pictures(project_dir) / name).unlink(missing_ok=True)
    return len(dropped)


def _tell(state: StateStore, event: dict[str, Any]) -> None:
    """Keep the worker's progress and messages.

    Args:
        state: The state file.
        event: A JSON event of the worker.
    """
    if event.get("event") == "progress":
        state.update(done=event.get("step", 0), total=event.get("steps", 0))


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
        if entry.get("status") != QUEUED:  # canceled while waiting
            return
        state.update(status=RUNNING, started=now())
    tmp: Path | None = None
    try:
        number = int(entry["model"])
        card, spec, layer = explained_model(project_dir, number)
        folder = ModelStore(project_dir).path(number)
        config = RunConfig.from_yaml((folder / RUN_CONFIG_FILE).read_text(encoding="utf-8"))
        pick = str(entry.get("pick") or "first")
        items = chosen_items(
            project_dir, config, str(entry["part"]), pick, int(entry["count"]), set(entry.get("names") or [])
        )
        if not items:  # its images left the part while it waited (deleted, excluded): no empty "done" (#1827)
            raise CodedError(
                "gradcam_no_images",
                "This part of the model's dataset version has no image.",
                part=entry["part"],
            )
        runner.environment.ensure(
            [*spec.packages, *EXTRA_PACKAGES], progress.check, partial(tell_message, state)
        )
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
            "count": int(entry["count"]),
            "only_wrong": pick == "wrong",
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
        state.update(status=FAILED, **failure_fields(exc), finished=now(), message="")
        raise RecordedFailure from exc
    finally:
        if tmp is not None:
            remove_tree(tmp)
