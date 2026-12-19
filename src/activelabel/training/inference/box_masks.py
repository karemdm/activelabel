"""Instance masks from boxes with SAM 2.1 (#626): suggestions a person reviews, in a segmentation project.

An object of a segmentation project that has a box but no outline yet (drawn as a rectangle by a person, or
suggested by a model) is a *box to segment*. The job sends the boxes of the chosen images to SAM 2.1 (Meta,
Apache-2.0) in the training environment (``training/workers/box_masks.py``): each box is the prompt of one
object, and its mask comes back as polygons. The object then becomes a pre-annotation (see
:mod:`activelabel.preannotate.run`): same class, same track and attributes, the polygons and the box of the
mask, the ``score`` SAM gives its mask and the SAM model as its ``model``. It is reviewed like any
pre-annotation:
*accept* keeps it, *reject* removes the object (its box with it), CVAT and FiftyOne replace it.

Rules that keep people's work safe: an object with an outline is never touched (a person's mask is never
replaced), and an object that changed while the job ran (moved, re-classed, outlined or deleted) is left as it
is. Nothing is written when the job is cancelled or fails.

In a Task made from a video, the boxes are propagated instead (SAM 2.1 video predictor): the frames that
have boxes to segment in the chosen range are the *key frames*; each box is the prompt of one object (its
track id; a box without one gets a new track id of the project) and SAM follows the object through the next
frames of the range, from the first key frame on. Each frame gets a pre-annotation per object SAM still sees
(its class, its track id, the presence score SAM gives it), except a frame where that track already has an
object (a person's mask stays as it is) and a frame a person reviewed as having no objects. The range starts
at a frame of the Task and takes at most ``VIDEO_FRAMES`` frames unless another limit is chosen.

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

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.core.storage import now
from activelabel.images.manifest import ACTIVE as IMAGE_ACTIVE
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob
from activelabel.labels.model import Label, annotations_lock, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.preannotate import run as preannotate
from activelabel.training.environment.shell import remove_tree
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import ImageTask, TaskStore

LOG = logging.getLogger(__name__)
WORKER = "box_masks"
KIND = "box_masks"
STATE_FILE = "box_masks.json"
#: Packages the worker needs in the training environment.
PACKAGES = ("torch", "torchvision", "pillow", "numpy", "transformers")
ACTIVE = (QUEUED, RUNNING)
#: Frames of a video a job takes by default from its first frame (the person may choose another limit).
VIDEO_FRAMES = 300
#: The box given to a propagated mask so that it is one object (its box is then taken from the mask).
WHOLE_FRAME = [0.0, 0.0, 1.0, 1.0]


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


def lifecycle(project_dir: Path) -> ToolJob:
    """The lifecycle of the masks job (its state is ``box_masks.json``).

    Args:
        project_dir: Folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(store(project_dir), WORKER, "box_masks_running")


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
        ``[{id, name, images, boxes, video, frames}]`` in the order of the tasks: ``video`` true for a Task
        made from a video, ``frames`` its number of images (frames), excluded ones included.
    """
    manifest = Manifest(project_dir).load()
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    out = []
    for task in TaskStore(project_dir).load():
        active = [i for i in task.images if i in manifest and manifest[i].status == IMAGE_ACTIVE]
        boxes = [sum(1 for lb in labels.get(i, []) if to_segment(lb)) for i in active]
        out.append(
            {
                "id": task.id,
                "name": task.name,
                "images": sum(1 for n in boxes if n),
                "boxes": sum(boxes),
                "video": task.source is not None,
                "frames": len(task.images),
            }
        )
    return out


def _task(project_dir: Path, task_id: int) -> ImageTask:
    """A task of the project.

    Args:
        project_dir: Folder of the project.
        task_id: Id of the task.

    Returns:
        The task.

    Raises:
        CodedError: ``task_not_found``.
    """
    task = next((t for t in TaskStore(project_dir).load() if t.id == task_id), None)
    if task is None:
        raise CodedError("task_not_found", "This task does not exist.", task=task_id)
    return task


def video_frames(project_dir: Path, task_id: int, first: int = 1, count: int = VIDEO_FRAMES) -> list[str]:
    """The active frames of a range of a Task made from a video, in the order of the video.

    Args:
        project_dir: Folder of the project.
        task_id: Id of the task.
        first: Position in the task (1-based) of the first frame of the range.
        count: Most frames in the range (excluded frames count as part of it).

    Returns:
        The image ids of the frames.

    Raises:
        CodedError: ``task_not_found``, or ``task_not_video`` for a task not made from a video.
    """
    task = _task(project_dir, task_id)
    if task.source is None:
        raise CodedError("task_not_video", "This task was not made from a video.", task=task_id)
    manifest = Manifest(project_dir).load()
    start = max(first, 1) - 1
    return [
        i
        for i in task.images[start : start + max(count, 0)]
        if i in manifest and manifest[i].status == IMAGE_ACTIVE
    ]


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
    ids: list[str] = list(manifest) if task_id is None else _task(project_dir, task_id).images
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
    segment that is still there, unchanged, gets the outline (and keeps its box); everything else is left as
    it is.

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
                made[0].bbox = source.bbox  # the person's box stays: the outline only adds the mask
                labels[at] = made[0]
                written += 1
            counts["objects"] += written
            counts["images"] += 1 if written else 0
        if counts["objects"]:
            save_annotations(project_dir, annotations)
    return counts


def video_items(project_dir: Path, frame_ids: list[str]) -> list[dict[str, Any]]:
    """What the worker reads for a video: the frames from the first key frame on, each with its prompts.

    Every box to segment is the prompt of the object of its track; a box without a track gets a new track id
    (after the largest of the project), so the masks of the next frames carry it.

    Args:
        project_dir: Folder of the project.
        frame_ids: The frames of the range, in the order of the video (those without a file are left out).

    Returns:
        ``[{"id", "path", "boxes": [{"label", "bbox", "track", "new"}]}]`` with absolute paths, ``new`` true
        for a box that had no track; empty when no frame has a box to segment.
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    annotations = load_annotations(project_dir)
    labels = annotations.images if annotations else {}
    tracks = [lb.track for items in labels.values() for lb in items if lb.track is not None]
    next_track = max(tracks, default=0) + 1
    out: list[dict[str, Any]] = []
    for frame_id in frame_ids:
        path = manifest.file_path(records[frame_id]) if frame_id in records else None
        if not path or not path.exists():
            continue
        boxes: list[dict[str, Any]] = []
        for lb in labels.get(frame_id, []):
            track = lb.track if lb.track is not None else next_track
            if not to_segment(lb) or any(b["track"] == track for b in boxes):
                continue  # one prompt per object and frame
            next_track += 1 if lb.track is None else 0
            boxes.append({"label": lb.label, "bbox": lb.bbox, "track": track, "new": lb.track is None})
        if boxes or out:
            out.append({"id": frame_id, "path": str(path.resolve()), "boxes": boxes})
    return out


def _propagated(labels: list[Label], item: dict[str, Any], prompt: dict[str, Any] | None) -> int | None:
    """Where the mask of one object goes on its frame.

    Args:
        labels: The objects of the frame.
        item: The worker's object (``label``, ``track``).
        prompt: The box this object was prompted with on this frame (as sent), or None.

    Returns:
        The index of the box it replaces, ``len(labels)`` to add it, or None to leave the frame as it is (the
        prompt box changed or went, or the track already has an object on a frame without a prompt).
    """
    if prompt is None:
        return None if any(lb.track == item["track"] for lb in labels) else len(labels)
    source_track = None if prompt["new"] else prompt["track"]
    return next(
        (
            k
            for k, lb in enumerate(labels)
            if to_segment(lb)
            and lb.label == prompt["label"]
            and lb.bbox == prompt["bbox"]
            and lb.track == source_track
        ),
        None,
    )


def apply_video_masks(
    project_dir: Path, items: list[dict[str, Any]], found: dict[str, list[dict[str, Any]]], model: str
) -> dict[str, int]:
    """Write the masks SAM propagated through the frames of a video as pre-annotations.

    On a key frame the mask replaces its box (when the box is still there, unchanged); on the other frames it
    is added, unless the track already has an object there (``kept``) or a person reviewed the frame as having
    no objects (``kept`` too).

    Args:
        project_dir: Folder of the project.
        items: What the worker was sent (see :func:`video_items`).
        found: Frame id -> the worker's objects (``label``, ``track``, ``score``, ``mask``).
        model: Key of the SAM model (written as the ``model`` of each suggestion).

    Returns:
        ``{"images": frames changed, "objects": masks written, "empty": masks without a region, "changed":
        boxes that changed or went while the job ran, or frames that went, "kept": masks not written where the
        track already had an object or on a frame reviewed as empty}``.
    """
    counts = {"images": 0, "objects": 0, "empty": 0, "changed": 0, "kept": 0}
    prompts = {(item["id"], box["track"]): box for item in items for box in item["boxes"]}
    manifest = Manifest(project_dir).load()
    with annotations_lock(project_dir):
        annotations = load_annotations(project_dir)
        if annotations is None or annotations.task is not Task.SEGMENTATION:
            counts["changed"] = sum(len(objects) for objects in found.values())
            return counts
        for frame_id, objects in found.items():
            if frame_id not in manifest or manifest[frame_id].status != IMAGE_ACTIVE:
                counts["changed"] += len(objects)
                continue
            labels = annotations.images.get(frame_id, [])
            if frame_id in annotations.images and not labels:  # reviewed by a person as having no objects
                counts["kept"] += len(objects)
                continue
            written = 0
            for item in objects:
                prompt = prompts.get((frame_id, item["track"]))
                at = _propagated(labels, item, prompt)
                if at is None:
                    counts["changed" if prompt else "kept"] += 1
                    continue
                made = preannotate.mask_labels([{**item, "bbox": WHOLE_FRAME, "model": model}])
                if not made:
                    counts["empty"] += 1
                    continue
                made[0].track = item["track"]
                if at < len(labels):
                    made[0].tags, made[0].attributes = labels[at].tags, labels[at].attributes
                    if to_segment(labels[at]):  # a person's box (a key frame) stays; a suggestion is replaced
                        made[0].bbox = labels[at].bbox
                    labels[at] = made[0]
                else:
                    labels.append(made[0])
                written += 1
            if written:
                annotations.images[frame_id] = labels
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
    video: bool = False,
) -> dict[str, Any]:
    """Queue the masks of the chosen images.

    Args:
        runner: The training runner (the job waits in the global queue, in the lane of its device).
        project: The project.
        project_dir: Folder of the project.
        images: The images whose boxes are segmented; for a video, the frames of the range, in order.
        task_id: The task the images were chosen from (shown with the job), or None.
        model: The SAM model (a key of ``MODELS``).
        device: Where the network runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``).
        video: Propagate the boxes of the key frames through the frames (see the module docstring).

    Returns:
        The state saved in ``box_masks.json``.

    Raises:
        CodedError: ``sam_model_unknown`` for a model that is not offered.
        JobRunning: ``box_masks_running`` when a masks job is already queued or running.
    """
    get_model(model)
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir, list(images), model, device, video=video),
        {"task": task_id, "images": len(images), "video": video},
        device=device,
        on_cancel=partial(cancel, runner, project.id, project_dir),
    )
    return lifecycle(project_dir).start(
        runner,
        enqueue,
        created=now(),
        started="",
        finished="",
        error="",
        phase="",
        message="",
        model=model,
        task=task_id,
        device=device,
        video=video,
        done=0,
        total=len(images),
        result={},
    )


def current(runner: TrainingRunner, project_dir: Path) -> dict[str, Any]:
    """The state of the last masks job; one left queued or running by a previous start of the app fails.

    Args:
        runner: The training runner.
        project_dir: Folder of the project.

    Returns:
        The saved state (``{}`` when the job was never asked for).
    """
    return lifecycle(project_dir).state(runner)


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path) -> dict[str, Any]:
    """Cancel a queued or running masks job (nothing is written).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The saved state.
    """
    return lifecycle(project_dir).cancel(runner, project_id)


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
    video: bool = False,
) -> None:
    """Body of the job: the environment, the worker, then the masks written as suggestions.

    The outcome is written to ``box_masks.json``: ``done`` with the ``result`` counts (see
    :func:`apply_masks` or :func:`apply_video_masks`, plus ``unreadable``), ``cancelled``, or ``failed``
    with a readable ``error``.

    Args:
        runner: The training runner (environment, temporary folders, worker processes).
        project: The project.
        project_dir: Folder of the project.
        images: The images whose boxes are segmented (for a video, the frames of the range).
        model: The SAM model (a key of ``MODELS``).
        device: Where the network runs.
        progress: Progress handle of the job (checked for cancellation).
        video: Propagate through the frames: the worker gets ``frames`` instead of ``items``.
    """
    state = store(project_dir)
    with state.lock:
        if state.read().get("status") != QUEUED:  # cancelled while waiting
            return
        state.update(status=RUNNING, started=now(), phase="environment", done=0, message="")
    tmp: Path | None = None
    try:
        items = video_items(project_dir, images) if video else worker_items(project_dir, images)
        if not items:
            raise ValueError("None of the chosen images has a box to segment.")
        runner.environment.ensure(PACKAGES, progress.check, partial(_tell, state))
        progress.check()
        state.update(phase="masks", message="", total=len(items), done=0)
        runner.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix="box-masks-", dir=runner.tmp_root))
        events = _Events(state, progress)
        spec = {
            "checkpoint": get_model(model).checkpoint,
            "device": device,
            "frames" if video else "items": items,
        }
        runner.run_worker(project.id, WORKER, spec, tmp, project_dir / "box_masks.log", progress, events)
        progress.check()
        state.update(phase="saving")
        written = (
            apply_video_masks(project_dir, items, events.found, model)
            if video
            else apply_masks(project_dir, events.found, model)
        )
        result = {**written, "unreadable": len(events.unreadable)}
        state.update(status=DONE, finished=now(), phase="", result=result)
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The masks from boxes of project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), phase="")
        raise RecordedFailure from exc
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
