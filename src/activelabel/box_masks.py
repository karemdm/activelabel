"""Instance masks from boxes with SAM 2.1 (#626): suggestions a person reviews, in a segmentation project.

An object of a segmentation project that has a box but no outline yet (drawn as a rectangle by a person, or
suggested by a model) is a *box to segment*. The job sends the boxes of the chosen images to SAM 2.1 (Meta,
Apache-2.0) in the training environment (``training/workers/box_masks.py``): each box is the prompt of one
object, and its mask comes back as polygons. The object then becomes a pre-annotation (see
:mod:`activelabel.preannotate`): same class, same track and attributes, the polygons and the box of the mask,
the ``score`` SAM gives its mask and the SAM model as its ``model``. It is reviewed like any pre-annotation:
*accept* keeps it, *reject* removes the object (its box with it), CVAT and FiftyOne replace it.

Rules that keep people's work safe: an object with an outline is never touched (a person's mask is never
replaced), and an object that changed while the job ran (moved, re-classed, outlined or deleted) is left as it
is. Nothing is written when the job is cancelled or fails.

Phases: ``environment`` (torch and transformers in the training environment, installed on first use, which
the interface confirms first), ``masks`` (the worker; the weights are downloaded into the job's temporary
folder only now, and removed with it) and ``saving``. The state is kept in ``box_masks.json``.
"""

from __future__ import annotations

import logging
import tempfile
from dataclasses import asdict, dataclass
from functools import partial
from pathlib import Path
from typing import Any

from activelabel import preannotate
from activelabel.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.curation.state_store import StateStore
from activelabel.errors import CodedError
from activelabel.images.manifest import ACTIVE as IMAGE_ACTIVE
from activelabel.images.manifest import Manifest
from activelabel.jobs import Cancelled, Progress, readable_error
from activelabel.labels import Label, annotations_lock, load_annotations, save_annotations
from activelabel.projects import Project
from activelabel.storage import now
from activelabel.tasks import Task
from activelabel.tasks_store import TaskStore
from activelabel.training.environment import remove_tree
from activelabel.training.runner import TrainingRunner

LOG = logging.getLogger(__name__)
WORKER = "box_masks"
KIND = "box_masks"
STATE_FILE = "box_masks.json"
#: Packages the worker needs in the training environment.
PACKAGES = ("torch", "torchvision", "pillow", "numpy", "transformers")
ACTIVE = (QUEUED, RUNNING)


@dataclass(frozen=True)
class SamModel:
    """One SAM 2.1 network the person can choose.

    Attributes:
        key: Identifier sent to the worker and written as the ``model`` of the suggestions.
        label: Name shown in the interface (model names are not translated).
        checkpoint: The Hugging Face Hub repository of the weights.
        licence: Licence of the weights.
        size_mb: Approximate download size of the weights, in MB.
    """

    key: str
    label: str
    checkpoint: str
    licence: str
    size_mb: int


DEFAULT = "sam2.1-small"
MODELS: tuple[SamModel, ...] = (
    SamModel(DEFAULT, "SAM 2.1 small", "facebook/sam2.1-hiera-small", "Apache-2.0", 185),
    SamModel("sam2.1-base", "SAM 2.1 base+", "facebook/sam2.1-hiera-base-plus", "Apache-2.0", 325),
)


def get_model(key: str) -> SamModel:
    """The SAM model with a key.

    Args:
        key: A key of ``MODELS``.

    Returns:
        The model.

    Raises:
        CodedError: ``sam_model_unknown`` when no model has this key.
    """
    for model in MODELS:
        if model.key == key:
            return model
    raise CodedError("sam_model_unknown", f"Unknown SAM model '{key}'.", model=key)


def listing() -> list[dict[str, Any]]:
    """The models as the interface lists them.

    Returns:
        ``[{key, label, checkpoint, licence, size_mb}]``, the default first.
    """
    return [asdict(m) for m in MODELS]


def store(project_dir: Path) -> StateStore:
    """The state file of the masks job of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The store of ``box_masks.json``.
    """
    return StateStore(project_dir, STATE_FILE)


def to_segment(label: Label) -> bool:
    """Whether an object is a box to segment: it has a box and no outline yet.

    Args:
        label: An object of a segmentation project.

    Returns:
        True for a box without polygons.
    """
    return bool(label.bbox) and not label.polygons


def task_counts(project_dir: Path) -> list[dict[str, Any]]:
    """Per task: the active images that have boxes to segment, and how many boxes.

    Args:
        project_dir: Folder of the project.

    Returns:
        ``[{id, name, images, boxes}]`` in the order of the tasks.
    """
    manifest = Manifest(project_dir).load()
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    out = []
    for task in TaskStore(project_dir).load():
        active = [i for i in task.images if i in manifest and manifest[i].status == IMAGE_ACTIVE]
        boxes = [sum(1 for lb in labels.get(i, []) if to_segment(lb)) for i in active]
        out.append(
            {"id": task.id, "name": task.name, "images": sum(1 for n in boxes if n), "boxes": sum(boxes)}
        )
    return out


def targets(project_dir: Path, task_id: int | None = None) -> list[str]:
    """The active images that have boxes to segment: of one task (in its order), or of the whole project.

    Args:
        project_dir: Folder of the project.
        task_id: Id of the task; None for every image of the project.

    Returns:
        The image ids.

    Raises:
        CodedError: ``task_not_found``.
    """
    manifest = Manifest(project_dir).load()
    ids: list[str] = list(manifest)
    if task_id is not None:
        task = next((t for t in TaskStore(project_dir).load() if t.id == task_id), None)
        if task is None:
            raise CodedError("task_not_found", "This task does not exist.", task=task_id)
        ids = task.images
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    return [
        i
        for i in ids
        if i in manifest
        and manifest[i].status == IMAGE_ACTIVE
        and any(to_segment(lb) for lb in labels.get(i, []))
    ]


def worker_items(project_dir: Path, image_ids: list[str]) -> list[dict[str, Any]]:
    """What the worker reads: each image file with its boxes to segment.

    Args:
        project_dir: Folder of the project.
        image_ids: The chosen images (those without a file or without a box are left out).

    Returns:
        ``[{"id", "path", "boxes": [{"label", "bbox"}]}]`` with absolute paths.
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    items = []
    for image_id in image_ids:
        boxes = [{"label": lb.label, "bbox": lb.bbox} for lb in labels.get(image_id, []) if to_segment(lb)]
        path = manifest.file_path(records[image_id]) if image_id in records else None
        if boxes and path and path.exists():
            items.append({"id": image_id, "path": str(path.resolve()), "boxes": boxes})
    return items


def apply_masks(project_dir: Path, found: dict[str, list[dict[str, Any]]], model: str) -> dict[str, int]:
    """Turn the boxes SAM segmented into pre-annotations with their outline.

    Each object of the worker names the box it was made from (``label`` and ``bbox`` as sent): only a box to
    segment that is still there, unchanged, is replaced; everything else is left as it is.

    Args:
        project_dir: Folder of the project.
        found: Image id -> the worker's objects (``label``, ``bbox``, ``score``, ``mask``).
        model: Key of the SAM model (written as the ``model`` of each suggestion).

    Returns:
        ``{"images": images changed, "objects": masks written, "empty": boxes whose mask had no region (left
        as boxes), "changed": boxes that changed or went while the job ran}``.
    """
    counts = {"images": 0, "objects": 0, "empty": 0, "changed": 0}
    manifest = Manifest(project_dir).load()
    with annotations_lock(project_dir):
        annotations = load_annotations(project_dir)
        if annotations is None or annotations.task is not Task.SEGMENTATION:
            counts["changed"] = sum(len(objects) for objects in found.values())
            return counts
        for image_id, objects in found.items():
            labels = annotations.images.get(image_id)
            if labels is None or image_id not in manifest or manifest[image_id].status != IMAGE_ACTIVE:
                counts["changed"] += len(objects)
                continue
            written = 0
            for item in objects:
                at = next(
                    (
                        k
                        for k, lb in enumerate(labels)
                        if to_segment(lb) and lb.label == item["label"] and lb.bbox == item["bbox"]
                    ),
                    None,
                )
                if at is None:
                    counts["changed"] += 1
                    continue
                made = preannotate.mask_labels([{**item, "model": model}])
                if not made:
                    counts["empty"] += 1
                    continue
                source = labels[at]
                made[0].track, made[0].tags, made[0].attributes = source.track, source.tags, source.attributes
                labels[at] = made[0]
                written += 1
            counts["objects"] += written
            counts["images"] += 1 if written else 0
        if counts["objects"]:
            save_annotations(project_dir, annotations)
    return counts


def start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    images: list[str],
    task_id: int | None,
    model: str = DEFAULT,
    device: str = "auto",
) -> dict[str, Any]:
    """Queue the masks of the chosen images (the caller checked that none is queued or running).

    Args:
        runner: The training runner (the job waits in the global queue, in the lane of its device).
        project: The project.
        project_dir: Folder of the project.
        images: The images whose boxes are segmented.
        task_id: The task the images were chosen from (shown with the job), or None.
        model: The SAM model (a key of ``MODELS``).
        device: Where the network runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).

    Returns:
        The state saved in ``box_masks.json``.

    Raises:
        CodedError: ``sam_model_unknown`` for a model that is not offered.
    """
    get_model(model)
    state = store(project_dir)
    with state.lock:  # the job starts only after its id is saved (it reads the state first)
        state.update(
            status=QUEUED,
            created=now(),
            started="",
            finished="",
            error="",
            phase="",
            message="",
            model=model,
            task=task_id,
            device=device,
            done=0,
            total=len(images),
            result={},
        )
        job_id = runner.enqueue_tool(
            project.id,
            KIND,
            partial(run, runner, project, project_dir, list(images), model, device),
            {"task": task_id, "images": len(images)},
            device=device,
            on_cancel=partial(cancel, runner, project.id, project_dir),
        )
        return state.update(job=job_id)


def current(runner: TrainingRunner, project_dir: Path) -> dict[str, Any]:
    """The state of the last masks job; one left queued or running by a previous start of the app fails.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.

    Returns:
        The saved state (``{}`` when the job was never asked for).
    """
    state = store(project_dir)
    data = state.read()
    if data.get("status") in ACTIVE and runner.tool_job(str(data.get("job") or "")) is None:
        data = state.update(status=FAILED, error="interrupted", finished=now(), phase="")
    return data


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path) -> dict[str, Any]:
    """Cancel a queued or running masks job (nothing is written).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The saved state.
    """
    state = store(project_dir)
    with state.lock:
        data = state.read()
        if data.get("status") not in ACTIVE:
            return data
        runner.cancel_tool(project_id, str(data.get("job") or ""), WORKER)
        if data.get("status") == QUEUED:
            return state.update(status=CANCELLED, finished=now(), phase="")
    return data


class _Events:
    """Takes the worker's events: the masks of each image, unreadable files and the progress."""

    def __init__(self, state: StateStore, progress: Progress) -> None:
        """Start collecting the events of one job.

        Args:
            state: The state file of the job.
            progress: Progress handle of the job.
        """
        self.found: dict[str, list[dict[str, Any]]] = {}
        self.unreadable: list[str] = []
        self._state = state
        self._progress = progress

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the worker (``masks``, ``skipped`` or ``progress``; others are ignored).

        Args:
            event: A JSON event of the worker.
        """
        kind = event.get("event")
        if kind == "masks":
            self.found[str(event.get("id"))] = list(event.get("objects") or [])
        elif kind == "skipped":
            self.unreadable.append(str(event.get("id")))
        elif kind == "progress":
            self._state.update(done=event.get("step", 0), total=event.get("steps", 0))
            self._progress.update(done=event.get("step"), total=event.get("steps"))


def run(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    images: list[str],
    model: str,
    device: str,
    progress: Progress,
) -> None:
    """Body of the job: the environment, the worker, then the masks written as suggestions.

    The outcome is written to ``box_masks.json``: ``done`` with the ``result`` counts (see
    :func:`apply_masks`, plus ``unreadable``), ``cancelled``, or ``failed`` with a readable ``error``.

    Args:
        runner: The training runner (environment, temporary folders, worker processes).
        project: The project.
        project_dir: Folder of the project.
        images: The images whose boxes are segmented.
        model: The SAM model (a key of ``MODELS``).
        device: Where the network runs.
        progress: Progress handle of the job (checked for cancellation).
    """
    state = store(project_dir)
    with state.lock:
        if state.read().get("status") != QUEUED:  # cancelled while waiting
            return
        state.update(status=RUNNING, started=now(), phase="environment", done=0, message="")
    tmp: Path | None = None
    try:
        items = worker_items(project_dir, images)
        if not items:
            raise ValueError("None of the chosen images has a box to segment.")
        runner.environment.ensure(PACKAGES, progress.check, partial(_tell, state))
        progress.check()
        state.update(phase="masks", message="", total=len(items), done=0)
        runner.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix="box-masks-", dir=runner.tmp_root))
        events = _Events(state, progress)
        spec = {"checkpoint": get_model(model).checkpoint, "device": device, "items": items}
        runner.run_worker(project.id, WORKER, spec, tmp, project_dir / "box_masks.log", progress, events)
        progress.check()
        state.update(phase="saving")
        result = {**apply_masks(project_dir, events.found, model), "unreadable": len(events.unreadable)}
        state.update(status=DONE, finished=now(), phase="", result=result)
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), phase="")
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The masks from boxes of project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), phase="")
    finally:
        if tmp is not None:
            remove_tree(tmp)


def _tell(state: StateStore, message: str) -> None:
    """Show what the environment set-up is doing.

    Args:
        state: The state file of the job.
        message: The step being done (a code the interface translates, such as ``train_env_install:torch``).
    """
    state.update(message=message)
