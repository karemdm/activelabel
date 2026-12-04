"""Runs training in a separate process, one run at a time for the whole app (docs/TRAINING.md).

A run goes through the phases ``environment`` (packages), ``preparing`` (the temporary folder and
``spec.json``) and ``training`` (the worker process). The worker is a standalone script that talks
by JSON lines on stdout (see ``workers/``); the runner turns them into ``run.json``,
``metrics.jsonl``, ``results.json`` and ``log.txt``. Every download goes to a temporary folder that
is removed when the run ends, whatever the outcome.

A single run that failed or was cancelled can be *resumed* (:func:`check_resume`): the worker reads its
``last.pt`` and goes on from the next epoch, provided the spec is the same (its ``digest``); the metrics
of the epochs after the checkpoint are dropped and the new ones appended.

A detection or instance segmentation run with ``tile_size`` (#331) trains on tiles: after the spec and its
digest are made, its photos are cut into tiles in the temporary folder (``tiling.py``) and ``run.json``
records ``tiling`` (a grid run: on each child).

A grid search or a run over every fold of a K-fold version trains several *children* one after
another (``r<N>/c1``, ``c2``...), in the same slot of the queue and the same temporary folder
(pretrained weights are downloaded once). The run ranks the grid combinations by the mean of the
selection metric over the folds; only the weights of the best child are kept, in the run's folder (during
the run, those of the best child so far). A cancelled grid, or one stopped early by a failure every child
would meet, ranks the children that finished (a *partial* ranking).
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import queue
import shutil
import statistics
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import IO, Any

from activelabel import __version__, preannotate, preannotate_options
from activelabel.active_learning import signals
from activelabel.datasets import DatasetNotFound, DatasetStore, common_count
from activelabel.errors import CodedError
from activelabel.images.manifest import Manifest
from activelabel.jobs import Cancelled, Job, JobFunction, JobManager, Progress
from activelabel.keypoints import schema_for
from activelabel.labels import Label, geometry_problem
from activelabel.projects import ProjectStore
from activelabel.scheduler import CPU, Scheduler, device_lane
from activelabel.storage import now, write_json
from activelabel.tasks import Task
from activelabel.training import augmentations, downloads, orphans, tiling
from activelabel.training.catalog import TILE_PARAM_NAMES, ModelSpec, get_model, lower_is_better
from activelabel.training.config import RunConfig
from activelabel.training.environment import TrainingEnvironment, kill_tree, remove_tree
from activelabel.training.models import EXPORT_FILES, FORMATS, ModelError, ModelNotFound, ModelStore
from activelabel.training.own_models import blocker, effective
from activelabel.training.own_models import packages as own_packages
from activelabel.training.public_models import get_public
from activelabel.training.quality import quality_alerts
from activelabel.training.runs import (
    CANCELLED,
    DONE,
    FAILED,
    QUEUED,
    RUNNING,
    RunNotFound,
    RunStore,
)

LOG = logging.getLogger(__name__)
WORKERS_DIR = Path(__file__).parent / "workers"
#: Worker script (a file of ``workers/``) of each kind of task.
WORKER_FILES = {
    "classification": "classification.py",
    "detection": "detection.py",
    "instance": "detection.py",
    "keypoints": "detection.py",
    "semantic": "segmentation.py",
    "regression": "regression.py",
}
#: Worker script of the families that have their own (the others use ``WORKER_FILES`` by kind of task).
FAMILY_WORKER_FILES = {"ultralytics": "yolo.py"}
OBJECT_KINDS = ("detection", "instance", "keypoints", "semantic")
EXTRA_PACKAGES = ("pillow", "numpy")  # the workers need nothing else
EXPORT_SCRIPT = WORKERS_DIR / "export_onnx.py"
PREDICT_SCRIPT = WORKERS_DIR / "predict.py"
#: Packages an export format needs besides the model's (installed only when a model is exported).
EXPORT_PACKAGES: dict[str, tuple[str, ...]] = {"onnx": ("onnx",), "torchscript": ()}
#: Hyperparameters the runner reads itself and hands to the worker in another form: the ``augmentation``
#: level becomes the list of techniques ``spec["augmentations"]``, and the tile settings (#331) the tiles of
#: ``spec["parts"]`` (``tiling.py``).
RESOLVED_PARAMS = ("augmentation", *TILE_PARAM_NAMES)
PACKAGES_RECORDED = ("torch", "torchvision", "timm", "pillow", "numpy")
COMES_LATER = "comes later"
#: Kinds of job of the runner (all heavy: each one waits for its device in the global queue).
RUNNER_KINDS = ("training", "preannotate", "export")
#: A job of the runner as it is put back in line: ``(kind, project id, number, export format or "")``.
QueueKey = tuple[str, int, int, str]
#: Function that queues again a saved job of the rest of the app (``analyze``, ``video_task``...).
Restorer = Callable[[dict[str, Any]], None]
#: Status fields of a child that are also shown on the run itself (progress of the current child).
TOP_FIELDS = ("phase", "epoch", "step", "steps", "message")
PROGRESS_EVERY = 1.0  # seconds between run.json writes for step progress
#: Spec keys that do not define the training (a resumed run may differ in them).
DIGEST_SKIPS = ("output_dir", "device", "resume", "digest")
#: Options added after runs could be resumed: at the model's default they stay out of the digest, so a run
#: stopped before they existed still resumes.
LATER_OPTIONS = ("accumulate", "grad_clip", "ema", "sampling", "deterministic", *TILE_PARAM_NAMES)
#: Statuses of a run that can be resumed.
RESUMABLE = (FAILED, CANCELLED)
#: Status of a child of a grid that never started because the grid stopped early (#732): not a failure.
SKIPPED = "skipped"
#: Failure codes every child of a grid would meet the same way (missing or changed data, the device, no
#: network for the pretrained weights, ``workers/options.py``): the grid stops at the first one (#732).
SYSTEMATIC_FAILURES = frozenset(
    {
        "dataset_images_missing",
        "dataset_images_changed",
        "device_unavailable",
        "device_invalid",
        "weights_download_failed",
    }
)
#: Failure codes of one child that never stop a grid: another batch size or model of the grid may fit.
ISOLATED_FAILURES = frozenset({"out_of_memory"})


class RunnerError(RuntimeError):
    """A readable reason why a run cannot start or failed, with a translation code when there is one."""

    def __init__(self, message: str, code: str = "", params: dict[str, Any] | None = None) -> None:
        """Keep the message and, when known, its code and parameters.

        Args:
            message: the readable (English) message.
            code: a key ``error.<code>`` of the translations ("" when the failure has none).
            params: the values the translated text names.
        """
        super().__init__(message)
        self.code = code
        self.params = dict(params or {})


def failure_fields(exc: BaseException) -> dict[str, Any]:
    """The fields ``run.json`` keeps about a failure: the message, plus its code and params when known.

    Args:
        exc: the error that stopped the run or child.

    Returns:
        ``{"error", "error_code", "error_params"}`` (the code is "" for a failure without one).
    """
    code, params = "", {}
    if isinstance(exc, RunnerError | CodedError):
        code, params = exc.code, exc.params
    return {"error": str(exc) or type(exc).__name__, "error_code": code, "error_params": params}


def warning_entry(event: dict[str, Any]) -> dict[str, Any]:
    """A worker ``warning`` event as kept in ``run.json``: ``{"code", "params", "message"}``.

    Args:
        event: the JSON event (``message`` and maybe ``code`` and ``params``).

    Returns:
        The entry (``code`` "" and empty ``params`` for a warning without a code).
    """
    params = event.get("params")
    return {
        "code": str(event.get("code") or ""),
        "params": dict(params) if isinstance(params, dict) else {},
        "message": str(event.get("message", "warning")),
    }


def val_image_count(project_dir: Path, store: RunStore, number: int) -> int | None:
    """Images of the validation part a finished run was scored on.

    Args:
        project_dir: folder of the project.
        store: runs of the project.
        number: number of the run (for a grid or all-folds run, its best child's fold counts).

    Returns:
        The size of the ``val`` part (or validation fold), or ``None`` when the dataset version is gone.
    """
    run = store.get(number)
    try:
        config = (
            store.child_config(number, run["best_child"]) if run.get("best_child") else store.config(number)
        )
        version = DatasetStore(project_dir).read(config.dataset)
    except (DatasetNotFound, KeyError, OSError, ValueError):
        return None
    folds = version.get("folds")
    if folds:
        return len(folds[config.fold if isinstance(config.fold, int) and config.fold < len(folds) else 0])
    return len((version.get("parts") or {}).get("val") or [])


def worker_key(model: ModelSpec) -> str:
    """What picks the worker of a model: its family when the family has its own worker, else its kind of task.

    Args:
        model: catalogue entry.

    Returns:
        A key of ``FAMILY_WORKER_FILES`` or ``WORKER_FILES``.
    """
    return model.family if model.family in FAMILY_WORKER_FILES else model.task_kind


def worker_script(task_kind: str) -> Path:
    """Script that trains this kind of task.

    Args:
        task_kind: kind of task of the model (a key of ``WORKER_FILES``), or a family with its own worker
            (a key of ``FAMILY_WORKER_FILES``).

    Returns:
        Path of the worker script in ``workers/``.

    Raises:
        RunnerError: the kind of task has no worker yet.
    """
    name = FAMILY_WORKER_FILES.get(task_kind) or WORKER_FILES.get(task_kind)
    script = WORKERS_DIR / name if name else None
    if script is None or not script.exists():
        raise RunnerError(f"Training {task_kind} models {COMES_LATER}.")
    return script


def download_env(tmp: Path) -> dict[str, str]:
    """Environment variables that send every download and cache of the worker to ``tmp``.

    Args:
        tmp: temporary folder of the run.

    Returns:
        Variable names and values (cache folders inside ``tmp``, unbuffered UTF-8 output).
    """
    cache = {
        "TORCH_HOME": tmp / "torch",
        "HF_HOME": tmp / "hf",
        "XDG_CACHE_HOME": tmp / "cache",
        "PIP_CACHE_DIR": tmp / "pip",
        "YOLO_CONFIG_DIR": tmp / "yolo-config",  # Ultralytics settings; its weights go to the working folder
        "TMPDIR": tmp,
        "TEMP": tmp,
        "TMP": tmp,
    }
    out = {k: str(v) for k, v in cache.items()}
    out["PYTHONUNBUFFERED"] = "1"
    out["PYTHONIOENCODING"] = "utf-8"
    return out


def spec_digest(spec: dict[str, Any], neutral: Mapping[str, Any] | None = None) -> str:
    """Fingerprint of what defines a training: model, parameters, classes, images and labels, augmentation.

    Args:
        spec: the worker spec (``build_spec``).
        neutral: parameters that do not count while they have this value (the defaults of
            :data:`LATER_OPTIONS`).

    Returns:
        A SHA-256 hex digest; the folder, the device and the resume flag do not count.
    """
    defining = {k: v for k, v in spec.items() if k not in DIGEST_SKIPS}
    if neutral and isinstance(defining.get("params"), dict):
        defining["params"] = {
            k: v for k, v in defining["params"].items() if k not in neutral or neutral[k] != v
        }
    return hashlib.sha256(json.dumps(defining, sort_keys=True).encode("utf-8")).hexdigest()


def selection_key(metric: str) -> str:
    """Name of the validation metric in an ``epoch`` event.

    Args:
        metric: name of the selection metric (for example ``accuracy``).

    Returns:
        The key of that metric in the event (``val_<metric>``).
    """
    return f"val_{metric}"


KIND_TASK = {
    "detection": Task.DETECTION,
    "instance": Task.SEGMENTATION,
    "semantic": Task.SEGMENTATION,
    "keypoints": Task.KEYPOINTS,
}


def pose_box(label: Label) -> list[float] | None:
    """Box of a pose label for training: its stored box grown to hold every visible point.

    A point moved outside the stored box (an edit, or a file whose box was not updated) must stay inside
    the box the model learns, so the box is the union of both.

    Args:
        label: a label with keypoints ``[x, y, visibility]`` and maybe a stored box.

    Returns:
        ``[x, y, w, h]`` (relative), or None when there is no box and no visible point.
    """
    shown = [p for p in label.keypoints or [] if (p[2] if len(p) > 2 else 2) > 0]
    xs, ys = [p[0] for p in shown], [p[1] for p in shown]
    if label.bbox:
        x, y, w, h = label.bbox[:4]
        xs, ys = [*xs, x, x + w], [*ys, y, y + h]
    if not xs:
        return None
    return [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)]


def _objects(
    own: list[dict[str, Any]], classes: list[str], kind: str, keypoints: int | None
) -> list[dict[str, Any]]:
    """Objects of an image for the spec: the class index and the one shape this kind of model trains on.

    A box for detection, polygons (3 or more points each) for instance segmentation (a box stands in
    for the polygon only in semantic segmentation), points for pose (all with ``keypoints`` points).
    Labels of another class or without that shape are left out. The geometry is the truth: an instance
    object carries no stored box (the worker takes the extent of its polygons, so box and mask agree),
    and a pose box always holds the visible points (:func:`pose_box`).

    Args:
        own: the labels of the image, as stored in the dataset version.
        classes: the class names of the run (the index is the class id).
        kind: ``detection``, ``instance``, ``semantic`` or ``keypoints``.
        keypoints: how many points a pose label must have (None: not checked).

    Returns:
        ``{"label": class index, <shape>: ...}`` per usable label.
    """
    out = []
    task = KIND_TASK[kind]
    for label in own:
        if label.get("label") not in classes:
            continue
        item = Label.from_dict(label)
        if kind == "semantic" and not item.polygons and item.bbox:
            shapes = {"bbox": item.bbox}
        elif geometry_problem(task, item, keypoints) is not None:
            continue
        elif kind == "keypoints":
            box = pose_box(item)
            shapes = {"keypoints": label["keypoints"], **({"bbox": box} if box else {})}
        else:
            names = {"detection": ("bbox",), "instance": ("polygons",), "semantic": ("polygons",)}
            shapes = {k: label[k] for k in names[kind] if label.get(k)}
        out.append({"label": classes.index(label["label"]), **shapes})
    return out


def _values(labels: list[dict[str, Any]], targets: list[str]) -> list[float | None]:
    """The value of each target in the labels of one image (regression, #619).

    Args:
        labels: the labels of the image in a dataset version (``label`` and ``value``).
        targets: the targets of the version, in order.

    Returns:
        One number per target, None where the image has no value of it (the first value of a target wins).
    """
    found: dict[str, float] = {}
    for lb in labels:
        if lb.get("value") is not None:
            found.setdefault(str(lb.get("label")), float(lb["value"]))
    return [found.get(t) for t in targets]


def build_spec(
    project_dir: Path,
    config: RunConfig,
    model: ModelSpec,
    run_dir: Path,
    version: dict[str, Any],
    device: str = "auto",
) -> dict[str, Any]:
    """The ``spec.json`` of the worker: absolute image paths and class indexes.

    Items are ``{"path", "label"}`` for classification, ``{"path", "values"}`` for regression (one number
    per target, None where the image has no value of it; an image without values is left out) and
    ``{"path", "objects"}`` for the other kinds (``objects``: ``label`` class index plus the label's
    ``bbox``, ``polygons`` and ``keypoints``); an image without objects is kept as a background image.
    ``augmentations`` is the resolved list of techniques the worker applies to the training images (a
    preset level gives its list).

    Args:
        project_dir: folder of the project.
        config: configuration of the single training (not a grid or an all-folds run).
        model: catalogue entry of the model.
        run_dir: folder where the worker writes its outputs.
        version: the dataset version (``classes``, ``parts``, ``folds``, ``labels``, ``type``, and for pose
            ``keypoints``: the schema whose left/right pairs are the default of a keypoint flip).
        device: the device the run asked for (``auto``, ``cpu``, ``cuda:N`` or ``mps``).

    Returns:
        The spec dict written to ``spec.json``, with its ``digest`` (:func:`spec_digest`).

    Raises:
        RunnerError: a grid or all-folds config, images no longer in the project or changed on disk
            (``dataset_images_missing``, ``dataset_images_changed``), labels without the
            shape the model trains on, an empty train or validation part, no keypoints, or keypoint flip
            pairs that name a point the labels do not have.
    """
    if config.fold == "all" or config.mode != "single":
        raise RunnerError("A grid or all-folds run is trained one child at a time.")
    folds = version.get("folds")
    parts: dict[str, list[str]] = {k: list(v) for k, v in (version.get("parts") or {}).items()}
    if folds:
        fold = config.fold if isinstance(config.fold, int) else 0
        parts["val"] = list(folds[fold])
        parts["train"] = [i for k, f in enumerate(folds) if k != fold for i in f]
    classes: list[str] = list(version["classes"])
    manifest = Manifest(project_dir)
    records = manifest.load()
    labels = version.get("labels") or {}
    out_parts: dict[str, list[dict[str, Any]]] = {}
    expected_points = (
        common_count(len(lb.get("keypoints") or []) for own in labels.values() for lb in own)
        if model.task_kind == "keypoints"
        else None
    )
    unusable: list[str] = []
    missing = 0
    changed = 0
    for name in ("train", "val", "test"):
        items: list[dict[str, Any]] = []
        for image_id in parts.get(name, []):
            record = records.get(image_id)
            problem = (
                manifest.file_problem(record) if record is not None else "missing"
            )  # quick: the size (#620)
            if record is None or problem == "missing":
                missing += 1
                continue
            if problem == "changed":
                changed += 1
                continue
            path = manifest.file_path(record)
            own = labels.get(image_id) or []
            if model.task_kind in OBJECT_KINDS:
                objects = _objects(own, classes, model.task_kind, expected_points)
                if own and not objects:
                    unusable.append(image_id)
                items.append({"path": str(path.resolve()), "objects": objects})
                continue
            if model.task_kind == "regression":
                values = _values(own, classes)
                if any(v is not None for v in values):
                    items.append({"path": str(path.resolve()), "values": values})
                continue
            if not own or own[0].get("label") not in classes:
                continue
            items.append({"path": str(path.resolve()), "label": classes.index(own[0]["label"])})
        out_parts[name] = items
    if missing:
        raise RunnerError(
            f"{missing} image(s) of this dataset version are no longer in the project or on disk.",
            "dataset_images_missing",
            {"count": missing},
        )
    if changed:
        raise RunnerError(
            f"{changed} image file(s) of this dataset version changed on disk after they were imported.",
            "dataset_images_changed",
            {"count": changed},
        )
    if unusable:
        raise RunnerError(
            f"{len(unusable)} image(s) of this dataset version have labels without the shape a "
            f"{model.task_kind} model trains on (for example {', '.join(unusable[:3])}): make a new "
            "version, which leaves such labels out."
        )
    if not out_parts["train"]:
        raise RunnerError("The training part has no labelled images.")
    if not out_parts["val"]:
        raise RunnerError("The validation part has no labelled images: make a version with validation.")
    extra: dict[str, Any] = {}
    if model.task_kind in OBJECT_KINDS:
        for name in ("train", "val"):
            if not any(i["objects"] for i in out_parts[name]):
                raise RunnerError(f"The {name} part has no labelled objects.")
        if model.task_kind == "keypoints":
            extra["num_keypoints"] = expected_points or 0
            if not extra["num_keypoints"]:
                raise RunnerError("The labels have no keypoints.")
    params = config.effective_params(model)
    points = extra.get("num_keypoints", 0)
    default_pairs = schema_for(version.get("keypoints"), points)["flip_pairs"] if points else None
    techniques = augmentations.resolve(
        params["augmentation"], config.augmentations, model.task_kind, default_pairs
    )
    highest = augmentations.max_flip_index(techniques)
    if highest >= points:
        raise RunnerError(
            f"The keypoint flip pairs name point {highest}, but the labels have {points} points "
            "(numbered from 0)."
        )
    spec = {
        **extra,
        "augmentations": techniques,
        "task": model.task_kind,
        "model": model.library_name,
        "family": model.family,
        "start": config.start,
        "params": params,
        "seed": params["seed"],
        "metric": config.metric or model.default_metric(),
        "lower_is_better": lower_is_better(config.metric or model.default_metric()),
        "classes": classes,
        "type": version["type"],
        "fold": config.fold if isinstance(config.fold, int) else None,
        "parts": out_parts,
        "output_dir": str(run_dir.resolve()),
        "device": device,
    }
    later = {name: model.param(name) for name in LATER_OPTIONS}
    spec["digest"] = spec_digest(spec, {k: v.default for k, v in later.items() if v is not None})
    return spec


def check_resume(project_dir: Path, store: RunStore, number: int) -> dict[str, Any]:
    """Whether a run can be resumed now: a single run that stopped with a checkpoint and the same training.

    Args:
        project_dir: folder of the project.
        store: runs of the project.
        number: number of the run.

    Returns:
        The spec the resumed training gets (``resume`` set).

    Raises:
        RunNotFound: unknown run.
        RunnerError: with the code ``run_not_resumable`` (not failed or cancelled), ``resume_composite`` (a
            grid or all-folds run), ``resume_no_checkpoint`` or ``resume_config_changed``.
    """
    run = store.get(number)
    if run["status"] not in RESUMABLE:
        raise RunnerError("Only a failed or cancelled run can be resumed.", "run_not_resumable")
    config = store.config(number)
    if config.is_composite():
        raise RunnerError(f"Resuming a grid or all-folds run {COMES_LATER}.", "resume_composite")
    run_dir = store.path(number)
    if not run.get("checkpoint_epoch") or not run.get("digest") or not (run_dir / "last.pt").exists():
        raise RunnerError("This run has no checkpoint to resume from.", "resume_no_checkpoint")
    changed = "The configuration or the data of this run changed since it stopped: start a new run."
    model = get_model(config.model)
    try:
        if model is None:
            raise RunnerError(f"Unknown model '{config.model}'.")
        version = DatasetStore(project_dir).read(config.dataset)
        spec = build_spec(
            project_dir, config, model, run_dir, version, str(run.get("device_choice") or "auto")
        )
    except (RunnerError, DatasetNotFound, KeyError):
        raise RunnerError(changed, "resume_config_changed") from None
    if spec["digest"] != run["digest"]:
        raise RunnerError(changed, "resume_config_changed")
    return {**spec, "resume": True}


@dataclass
class EpochClock:
    """Progress of a training job in epochs, over every training of its run (the queue's time left).

    The queue estimates the time left of a job from the time so far divided by its ``done`` (#732), so the
    job's ``done`` and ``total`` count the same unit over the whole job: epochs, those of every child of a
    grid or all-folds run added up. A training that ends before its last epoch (``patience``, a failure)
    takes the epochs it did not train out of ``total``; a resumed one does not count the epochs it does not
    train again.

    Attributes:
        total: epochs the job plans to train (a resumed training's included).
        before: epochs trained by the trainings of the job that ended.
        current: last epoch reported by the training in progress.
        skipped: epochs a resumed training does not train again.
    """

    total: int
    before: int = 0
    current: int = 0
    skipped: int = 0

    def report(self, progress: Progress) -> None:
        """Give the job its epochs done and planned.

        Args:
            progress: progress handle of the job.
        """
        done = self.before + self.current - self.skipped
        progress.update(done=done, total=max(0, self.total - self.skipped))

    def epoch(self, progress: Progress, epoch: int) -> None:
        """The training in progress finished an epoch.

        Args:
            progress: progress handle of the job.
            epoch: the epoch (1-based) the training finished.
        """
        self.current = epoch
        self.report(progress)

    def resumed(self, progress: Progress, epoch: int) -> None:
        """The training in progress goes on after ``epoch``, trained by an earlier job.

        Args:
            progress: progress handle of the job.
            epoch: the last epoch of the checkpoint.
        """
        self.skipped += epoch
        self.current = epoch
        self.report(progress)

    def ended(self, planned: int) -> None:
        """The training in progress ended: its epochs are done, those it did not train leave the total.

        The job sees the new total at the next epoch (this never checks for cancellation).

        Args:
            planned: epochs the training was given.
        """
        self.total -= max(0, planned - self.current)
        self.before += self.current
        self.current = 0


@dataclass
class _Target:
    """Where one training writes: its folder (metrics, results, weights), the log and its status.

    Attributes:
        dir: folder of the training's files.
        log: the log file.
        update: changes the training's status fields.
        clock: the job's progress in epochs (shared by the children of a run).
    """

    dir: Path
    log: Path
    update: Callable[..., Any]
    clock: EpochClock


def _drop_metrics_after(path: Path, epoch: int) -> None:
    """Remove the rows of ``metrics.jsonl`` after ``epoch`` (a resumed training writes them again).

    Args:
        path: the ``metrics.jsonl`` file (nothing happens when it does not exist).
        epoch: the last epoch kept.
    """
    if not path.exists():
        return
    kept = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and int(row.get("epoch") or 0) <= epoch:
            kept.append(line)
    path.write_text("".join(f"{line}\n" for line in kept), encoding="utf-8", newline="\n")


def _finished_or_gone(job: Job | None) -> bool:
    """Whether a tool job no longer needs its cancel hook.

    Args:
        job: the job, or None when the job list already dropped it (only the last finished jobs are kept).

    Returns:
        ``True`` when the job is unknown or has finished (done, failed or cancelled).
    """
    return job is None or job.status in (DONE, FAILED, CANCELLED)


def _pump_lines(stream: IO[str], lines: queue.Queue[str | None]) -> None:
    """Move the lines of a process's output to a queue (``None`` marks the end); runs in a thread.

    Args:
        stream: output stream of the process.
        lines: queue that receives every line, then ``None`` at the end of the stream.
    """
    for line in stream:
        lines.put(line)
    lines.put(None)


def _tool_line(
    state: dict[str, Any], on_event: Callable[[dict[str, Any]], None] | None, text: str, log: IO[str]
) -> None:
    """Handle one output line of a tool process (export, pre-annotation): log it and keep its outcome.

    ``prediction`` events are not written to the log; plain text lines are, and the last three are kept for
    the error message.

    Args:
        state: mutable state of the process (``results``, ``tail``, ``error`` with ``error_code`` and
            ``error_params``).
        on_event: function that receives every JSON event of the process.
        text: the line without its line break.
        log: open log file.
    """
    try:
        event = json.loads(text)
    except ValueError:
        event = None
    if not (isinstance(event, dict) and event.get("event") == "prediction"):
        log.write(text + "\n")
        log.flush()
    if not isinstance(event, dict):
        if text.strip():
            state["tail"] = [*state["tail"], text.strip()][-3:]  # for the error message
        return
    if on_event is not None:
        on_event(event)
    if event.get("event") == "done":
        state["results"] = event.get("results") or {}
    elif event.get("event") == "error":
        state["error"] = str(event.get("message", "error"))
        params = event.get("params")
        state["error_code"] = str(event.get("code") or "")
        state["error_params"] = dict(params) if isinstance(params, dict) else {}


def _send_message(update: Callable[..., Any], message: str) -> None:
    """Show a set-up message (environment preparation) through ``update(message=...)``.

    Args:
        update: function that stores the status fields.
        message: text to show.
    """
    update(message=message)


def _report_step(store: RunStore, number: int, progress: Progress, message: str) -> None:
    """Show a set-up message (environment preparation) in the job and in the run.

    Args:
        store: runs of the project.
        number: number of the run.
        progress: progress handle of the job.
        message: text to show.
    """
    progress.update(message=message)
    store.update(number, message=message)


def _update_child(store: RunStore, number: int, index: int, **fields: Any) -> None:
    """Write the fields a child training reports: the top-level ones also go to the run itself.

    Args:
        store: runs of the project.
        number: number of the run.
        index: position of the child in the run's ``children``.
        **fields: status fields of the child; those in ``TOP_FIELDS`` are copied to the run, and
            ``message`` is kept only there.
    """
    top = {k: v for k, v in fields.items() if k in TOP_FIELDS}
    own = {k: v for k, v in fields.items() if k != "message"}
    store.update_child(number, index, top=top, **own)


class _PredictionEvents:
    """Collects the events of a pre-annotation process: labels and confidence per image, unreadable images."""

    def __init__(
        self,
        runs: preannotate.PreannotationStore,
        number: int,
        progress: Progress,
        total: int,
        min_region: float = preannotate.MIN_REGION,
        simplify: float = preannotate.SIMPLIFY,
    ) -> None:
        """Start collecting events of one pre-annotation run.

        Args:
            runs: store of the pre-annotation runs.
            number: number of the pre-annotation run.
            progress: progress handle of the job.
            total: number of images sent to the process (used until it reports its own total).
            min_region: smallest mask region kept, as a share of the image.
            simplify: outline simplification of the masks, as a share of the perimeter.
        """
        self.predictions: dict[str, list[Label]] = {}
        self.signals: dict[str, dict[str, Any]] = {}  # the confidence summary of each image (active learning)
        self.min_region = min_region
        self.simplify = simplify
        self.unreadable: list[str] = []
        self._runs = runs
        self._number = number
        self._progress = progress
        self._total = total
        self._last = 0.0

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the process (``prediction``, ``skipped`` or ``progress``).

        Args:
            event: a JSON event of the process; other kinds are ignored.
        """
        kind = event.get("event")
        if kind == "prediction":
            self.predictions[str(event["id"])] = preannotate.mask_labels(
                event.get("labels") or [], self.min_region, self.simplify
            )
            if isinstance(event.get("signals"), dict):
                self.signals[str(event["id"])] = event["signals"]
        elif kind == "skipped":
            self.unreadable.append(str(event.get("id")))
        elif kind == "progress" and time.monotonic() - self._last >= PROGRESS_EVERY:
            self._last = time.monotonic()
            self._runs.update(self._number, done=event.get("step", 0), total=event.get("steps", self._total))
            self._progress.update(done=event.get("step"), total=event.get("steps"))


@dataclass(frozen=True)
class Predictor:
    """A saved model checked for predicting on a project's images (:meth:`TrainingRunner.predictor`).

    Attributes:
        card: the model card.
        folder: the model's folder.
        public: the catalogue entry of a public model; None for a model trained here.
        model: the catalogue model of a model trained here; None for a public model.
        kind: kind of task of the model (``classification``, ``detection``...).
        project: the project, as it is now.
        removed: classes of the model the project does not have.
        packages: packages the worker needs in the training environment.
        checking: an own model run by its check (#728): its settings may still be incomplete and it predicts
            its own category names (no mapping).
    """

    card: dict[str, Any]
    folder: Path
    public: Any
    model: ModelSpec | None
    kind: str
    project: Any
    removed: list[str]
    packages: tuple[str, ...]
    checking: bool = False


def saved_key(entry: dict[str, Any]) -> QueueKey | None:
    """The runner's key of a job saved in ``queue.json``.

    Args:
        entry: the saved job (``kind``, ``project_id`` and ``params``).

    Returns:
        ``(kind, project id, number, format)``; None for a job of another part of the app or a damaged entry.
    """
    params = entry.get("params")
    if entry.get("kind") not in RUNNER_KINDS or not isinstance(params, dict):
        return None
    try:
        number = int(params["number"])
        return (str(entry["kind"]), int(entry["project_id"]), number, str(params.get("format") or ""))
    except (KeyError, TypeError, ValueError):
        return None


def stops_grid(failure: dict[str, Any], prepared: bool, earlier: list[dict[str, Any]]) -> bool:
    """Whether the failure of a child stops its grid: the children left would fail the same way (#732).

    A child that fails while it is prepared (its spec, its tiles) or with a systematic code
    (:data:`SYSTEMATIC_FAILURES`) stops the grid; so does the second child when it fails with the same code as
    the first. A failure without a code or with an isolated one (:data:`ISOLATED_FAILURES`) never does, after
    the preparation.

    Args:
        failure: the child's :func:`failure_fields`.
        prepared: whether the child's spec was ready and its training had started.
        earlier: the entries of ``children`` before this child.

    Returns:
        True when the grid stops here.
    """
    code = str(failure.get("error_code") or "")
    if not prepared:
        return True
    if not code or code in ISOLATED_FAILURES:
        return False
    if code in SYSTEMATIC_FAILURES:
        return True
    return len(earlier) == 1 and earlier[0].get("status") == FAILED and earlier[0].get("error_code") == code


def _describe(entry: dict[str, Any]) -> str:
    """Short text for a child in the log: its grid values and fold (``training`` when it has neither).

    Args:
        entry: the child's entry of ``children`` (``values``, ``fold``).

    Returns:
        For example ``lr=0.01, fold 2``.
    """
    parts = [f"{k}={v}" for k, v in (entry.get("values") or {}).items()]
    if entry.get("fold") is not None:
        parts.append(f"fold {int(entry['fold']) + 1}")
    return ", ".join(parts) or "training"


def run_models(config: RunConfig) -> dict[str, ModelSpec]:
    """The catalogue entry of each model a run trains.

    Args:
        config: the run's configuration (``models``, else ``model``).

    Returns:
        Id to catalogue entry, in the order the run trains them.

    Raises:
        RunnerError: a model is no longer in the catalogue.
    """
    out = {}
    for model_id in config.model_ids():
        model = get_model(model_id)
        if model is None:
            raise RunnerError(f"Unknown model '{model_id}'.")
        out[model_id] = model
    return out


def child_entry(config: RunConfig, child: RunConfig, index: int, n_folds: int) -> dict[str, Any]:
    """The entry of a child in the ``children`` of ``run.json``.

    Args:
        config: the configuration of the grid or all-folds run.
        child: the child's single-mode configuration (from :meth:`RunConfig.children`).
        index: the child's position (0 for the first).
        n_folds: folds per combination (1 without K-fold).

    Returns:
        ``{id, combo, fold, model, values, status}``: ``values`` holds the child's value of each grid list,
        plus ``model`` when the run varies the model (#730).
    """
    values: dict[str, Any] = {"model": child.model} if config.models else {}
    values |= {n: (child.start if n == "start" else child.params.get(n)) for n in sorted(config.grid)}
    return {
        "id": f"c{index + 1}",
        "combo": index // n_folds + 1,
        "fold": child.fold,
        "model": child.model,
        "values": values,
        "status": QUEUED,
    }


def rank_children(
    entries: list[dict[str, Any]], results: dict[str, dict[str, Any] | None], metric: str, n_folds: int
) -> dict[str, Any]:
    """Rank the grid combinations by the mean validation ``metric`` over their folds.

    Higher is better, except for the error metrics of :data:`activelabel.training.catalog.LOWER_IS_BETTER`.

    Args:
        entries: the ``children`` of ``run.json`` (``id``, ``combo``, ``fold``, ``values``, ``model``).
        results: ``results.json`` of each finished child by id (``None`` for a failed one).
        metric: selection metric (a key of ``results["val"]``).
        n_folds: folds per combination (1 without K-fold).

    Returns:
        ``{"ranking", "best_combo", "best_child", "best_value", "best_fold_value", "folds"}``
        (``best_value`` is the mean over the folds, ``best_fold_value`` the score of ``best_child``).
        A ranking row has ``rank``, ``combo``, ``values``, ``model`` and its ``params_m`` (``None`` for a
        child recorded before the model was kept, or a size the catalogue does not know), ``children``,
        ``scores`` (per finished child), ``mean``,
        ``std``, ``complete`` and ``closed`` (every child done or failed: not cancelled, skipped or still
        to train; an entry without ``status`` counts as done); closed then complete combinations come
        first. A value that is not a finite number counts as missing, so a combination without any finite
        value has no ``mean`` and ranks last. ``best_child`` is the best fold of the best combination, which
        must be closed (``None`` when no closed combination has a value).
    """
    combos: dict[int, list[dict[str, Any]]] = {}
    for entry in entries:
        combos.setdefault(int(entry["combo"]), []).append(entry)
    ranking: list[dict[str, Any]] = []
    for combo, members in combos.items():
        scores: dict[str, float] = {}
        for entry in members:
            value = ((results.get(entry["id"]) or {}).get("val") or {}).get(metric)
            # NaN or infinity (a diverged training; json.loads reads NaN) is no score: ranked last, never best
            if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
                scores[entry["id"]] = float(value)
        values = list(scores.values())
        model = members[0].get("model")
        spec = get_model(str(model)) if model else None
        ranking.append(
            {
                "combo": combo,
                "values": members[0].get("values") or {},
                "model": model,
                "params_m": spec.params_m if spec else None,
                "children": [e["id"] for e in members],
                "scores": scores,
                "mean": statistics.fmean(values) if values else None,
                "std": statistics.pstdev(values) if values else None,
                "complete": len(values) == len(members),
                "closed": all(e.get("status", DONE) in (DONE, FAILED) for e in members),
            }
        )
    sign = -1.0 if lower_is_better(metric) else 1.0  # the best mean first either way
    ranking.sort(
        key=lambda r: (
            r["mean"] is not None and r["closed"],
            r["mean"] is not None,
            r["complete"],
            sign * (r["mean"] or 0.0),
            -r["combo"],
        ),
        reverse=True,
    )
    for position, row in enumerate(ranking, start=1):
        row["rank"] = position
    top = ranking[0] if ranking and ranking[0]["mean"] is not None and ranking[0]["closed"] else None
    best_child = max(top["scores"], key=lambda c: sign * top["scores"][c]) if top else None
    return {
        "ranking": ranking,
        "best_combo": top["combo"] if top else None,
        "best_child": best_child,
        "best_value": top["mean"] if top else None,
        "best_fold_value": top["scores"][best_child] if top and best_child else None,
        "folds": n_folds,
    }


_remove_tree = remove_tree


class TrainingRunner:
    """Training runs, pre-annotations and exports of every project; each waits for its device in the queue."""

    def __init__(
        self,
        workspace: Path,
        project_dir: Callable[[int], Path],
        project_ids: Callable[[], list[int]] | None = None,
        project: Callable[[int], Any] | None = None,
        environment: TrainingEnvironment | None = None,
        scripts: Callable[[str], Path] = worker_script,
        poll: float = 0.2,
        scheduler: Scheduler | None = None,
        lane: Callable[[str], str] | None = None,
    ) -> None:
        """Create the runner; nothing runs until a run is queued.

        Args:
            workspace: folder of the app's data (temporary folders go to ``training/tmp`` inside it).
            project_dir: function that gives the folder of a project by id.
            project_ids: function that lists the project ids (used by ``recover``); none by default.
            project: function that gives a project by id; by default it is read from its folder.
            environment: training environment; by default one inside ``workspace``.
            scripts: function that gives the worker script of a kind of task (or of a family with its own).
            poll: seconds to wait for a line of output before checking for cancellation.
            scheduler: the app's global queue (shared with the other activities); by default one of its own.
            lane: function that gives the queue lane of a device choice; by default ``auto`` is the first
                NVIDIA GPU, else the Apple GPU, else the CPU (looked up once, when first needed).
        """
        self.workspace = Path(workspace)
        self._project_dir = project_dir
        self._project_ids = project_ids or (lambda: [])
        self._project_lookup = project
        self.environment = environment or TrainingEnvironment(self.workspace)
        self._scripts = scripts
        self._poll = poll
        self.tmp_root = self.workspace / "training" / "tmp"
        self._jobs = JobManager(scheduler=scheduler)
        self._lane = lane or self._auto_lane
        self._gpus: tuple[int, bool] | None = None
        self._closing = False
        self._positions: dict[tuple[int, int], int] = {}
        self._lock = threading.RLock()  # re-entered by _write_positions when a submit changes the queue
        self._waiting: list[tuple[int, int]] = []
        self._job_ids: dict[tuple[int, int], str] = {}
        self._procs: dict[tuple[int, int], subprocess.Popen[str]] = {}
        self._tmp: dict[tuple[int, int], Path] = {}
        self._export_procs: dict[tuple[int, int, str], subprocess.Popen[str]] = {}
        self._pre_jobs: dict[tuple[int, int], str] = {}
        self._tool_cancels: dict[str, Callable[[], Any]] = {}  # job id -> how the tool's owner cancels it
        self._jobs.scheduler.listen(self._write_positions)

    @property
    def scheduler(self) -> Scheduler:
        """The queue the runner's jobs wait in.

        Returns:
            The scheduler (the app's global one when it was given).
        """
        return self._jobs.scheduler

    def _auto_lane(self, device: str) -> str:
        """Queue lane of a device choice, looking for GPUs once (only when ``auto`` is first met).

        Args:
            device: ``auto``, ``cpu``, ``cuda:N`` or ``mps``.

        Returns:
            The lane (:func:`activelabel.scheduler.device_lane`).
        """
        if device not in ("", "auto"):
            return device
        if self._gpus is None:
            self._gpus = (self.environment.gpu_count(), self.environment.mps_hint())
        return device_lane(device, *self._gpus)

    def _project(self, project_id: int) -> Any:
        """The project (type and classes), read from its folder when no lookup was given.

        Args:
            project_id: id of the project.

        Returns:
            The project.
        """
        if self._project_lookup is not None:
            return self._project_lookup(project_id)
        return ProjectStore(self._project_dir(project_id).parent).get(project_id)

    # -- public ------------------------------------------------------------

    def store(self, project_id: int) -> RunStore:
        """Runs of a project.

        Args:
            project_id: id of the project.

        Returns:
            The run store of the project.
        """
        return RunStore(self._project_dir(project_id))

    def enqueue(self, project_id: int, number: int) -> None:
        """Queue a stored run; it starts when no other run is running.

        Args:
            project_id: id of the project.
            number: number of the stored run.
        """
        key = (project_id, number)
        try:
            device = str(self.store(project_id).get(number).get("device_choice") or "auto")
        except RunNotFound:
            device = "auto"  # deleted meanwhile: the job ends at once
        with self._lock:
            self._waiting.append(key)
            job = self._jobs.submit(
                project_id,
                "training",
                lambda p: self._execute(key, p),
                {"number": number},
                device=self._lane(device),
            )
            self._job_ids[key] = job.id
        self._write_positions()

    def cancel(self, project_id: int, number: int) -> dict[str, Any]:
        """Cancel a queued or running run (a running one has its process tree killed).

        Args:
            project_id: id of the project.
            number: number of the run.

        Returns:
            The run as it is after the call (a running one is waited for up to 10 seconds; one that
            was neither queued nor running is returned unchanged).

        Raises:
            RunNotFound: unknown run.
        """
        key = (project_id, number)
        store = self.store(project_id)
        run = store.get(number)
        if run["status"] not in (QUEUED, RUNNING):
            return run
        with self._lock:
            job_id = self._job_ids.get(key)
            was_waiting = key in self._waiting
            if was_waiting:
                self._waiting.remove(key)
                self._job_ids.pop(key, None)  # the job is cancelled below and will never run
            proc = self._procs.get(key)
        if job_id:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)
        if run["status"] == QUEUED and (was_waiting or not job_id):
            with self._lock:
                self._positions.pop(key, None)
            run = store.update(number, status=CANCELLED, finished=now(), queue_position=None, phase="")
            self._write_positions()
        elif run["status"] == RUNNING:
            deadline = time.monotonic() + 10
            while run["status"] == RUNNING and time.monotonic() < deadline:
                time.sleep(0.05)
                run = store.get(number)
        return run

    def enqueue_export(self, project_id: int, number: int, fmt: str) -> dict[str, Any]:
        """Queue the export of a saved model (in the same queue as the training runs).

        An export already queued or running is left as it is.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format (one of ``FORMATS``).

        Returns:
            The model card.

        Raises:
            ModelNotFound: unknown model.
            ModelError: unknown format, a public model (it has no weights to export) or a model that cannot
                be exported to that format (``export_not_available``).
        """
        if fmt not in FORMATS:
            raise ModelError(
                "format_invalid", f"The format must be one of: {', '.join(FORMATS)}.", choices=list(FORMATS)
            )
        store = ModelStore(self._project_dir(project_id))
        card = store.get(number)
        if card.get("source") == "public":
            raise ModelError(
                "public_model_no_export",
                "A public model has no weights here to export (they are downloaded when used).",
            )
        if fmt not in card["export_formats"]:
            raise ModelError(
                "export_not_available",
                f"Models of this kind cannot be exported to {fmt} yet: download the PyTorch weights.",
                format=fmt,
            )
        if ((card.get("exports") or {}).get(fmt) or {}).get("status") in (QUEUED, RUNNING):
            return card
        card = store.set_export(number, fmt, status=QUEUED, error="", message="", requested=now())
        self._submit_export(project_id, number, fmt)
        return card

    def _submit_export(self, project_id: int, number: int, fmt: str) -> None:
        """Put the job of an export (already marked queued on the model card) in the queue, on the CPU lane.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format.
        """
        self._jobs.submit(
            project_id,
            "export",
            lambda p: self._export(project_id, number, fmt, p),
            {"number": number, "format": fmt},
            device=CPU,
        )

    def enqueue_preannotation(self, project_id: int, number: int) -> None:
        """Queue a stored pre-annotation run (in the same queue as the training runs).

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.
        """
        try:
            run = preannotate.PreannotationStore(self._project_dir(project_id)).get(number)
            device = str(run.get("device") or "auto")
        except preannotate.RunNotFound:
            device = "auto"  # deleted meanwhile: the job ends at once
        job = self._jobs.submit(
            project_id,
            "preannotate",
            lambda p: self._preannotate(project_id, number, p),
            {"number": number},
            device=self._lane(device),
        )
        with self._lock:
            self._pre_jobs[(project_id, number)] = job.id

    def cancel_preannotation(self, project_id: int, number: int) -> None:
        """Cancel a queued or running pre-annotation (nothing is written for a cancelled run).

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.

        Raises:
            preannotate.RunNotFound: unknown run.
        """
        runs = preannotate.PreannotationStore(self._project_dir(project_id))
        run = runs.get(number)
        if run["status"] not in (QUEUED, RUNNING):
            return
        with self._lock:
            job_id = self._pre_jobs.get((project_id, number))
            proc = self._export_procs.get((project_id, number, "predict"))
        if job_id:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)
        if run["status"] == QUEUED:
            runs.update(number, status=CANCELLED, finished=now())
            with self._lock:
                self._pre_jobs.pop((project_id, number), None)
        else:
            deadline = time.monotonic() + 10
            while runs.get(number)["status"] == RUNNING and time.monotonic() < deadline:
                time.sleep(0.05)

    def enqueue_tool(
        self,
        project_id: int,
        kind: str,
        function: JobFunction,
        params: dict[str, Any] | None = None,
        device: str = "auto",
        on_cancel: Callable[[], Any] | None = None,
    ) -> str:
        """Queue other heavy work (such as the embeddings of the similarity map) in the global queue.

        It waits in the lane of its device like the training runs, exports and pre-annotations, so two heavy
        jobs never run together on one device.

        Args:
            project_id: id of the project.
            kind: what the job does (listed with it).
            function: the work; receives the job's progress handle.
            params: what the job is about.
            device: where the work computes (``auto``, ``cpu``, ``cuda:N`` or ``mps``): its lane.
            on_cancel: how the owner of the job cancels it (records it and stops its worker); the global
                queue's cancel button calls it (:meth:`cancel_job`). Without it the job is only asked to stop.

        Returns:
            The id of the queued job.
        """
        job_id = self._jobs.submit(project_id, kind, function, params, device=self._lane(device)).id
        with self._lock:
            for old in [k for k in self._tool_cancels if _finished_or_gone(self.tool_job(k))]:
                del self._tool_cancels[old]  # finished (or dropped from the job list) tools need no cancel
            if on_cancel is not None:
                self._tool_cancels[job_id] = on_cancel
        return job_id

    def tool_job(self, job_id: str) -> Job | None:
        """A job queued with :meth:`enqueue_tool`.

        Args:
            job_id: id of the job.

        Returns:
            The job, or None when this runner does not know it (for example after a restart).
        """
        try:
            return self._jobs.get(job_id)
        except KeyError:
            return None

    def cancel_tool(self, project_id: int, job_id: str, name: str) -> None:
        """Cancel a job queued with :meth:`enqueue_tool` and stop its worker process.

        Args:
            project_id: id of the project.
            job_id: id of the job.
            name: name the job gave its worker process (see :meth:`run_worker`).
        """
        with self._lock:
            proc = self._export_procs.get((project_id, 0, name))
        if self.tool_job(job_id) is not None:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)

    def run_worker(
        self,
        project_id: int,
        name: str,
        spec: dict[str, Any],
        tmp: Path,
        log_file: Path,
        progress: Progress,
        on_event: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        """Run the worker script ``<name>.py`` (a file of ``training/workers``) in the training environment.

        Args:
            project_id: id of the project.
            name: file name of the worker without ``.py``; also the key used to cancel it.
            spec: what the worker reads (written to ``tmp/spec.json``).
            tmp: temporary folder of the job (working directory and download cache).
            log_file: file that receives the process output.
            progress: progress handle of the job (checked for cancellation).
            on_event: function that receives every JSON event of the process.

        Returns:
            The ``results`` of the worker's ``done`` event.
        """
        spec_file = tmp / "spec.json"
        spec_file.write_text(json.dumps(spec), encoding="utf-8")
        script = self._scripts("classification").parent / f"{name}.py"
        cmd = [str(self.environment.python()), str(script), str(spec_file)]
        log_file.parent.mkdir(parents=True, exist_ok=True)
        return self._run_export(project_id, 0, name, cmd, tmp, log_file, progress, on_event, name)

    def has_active(self, project_id: int) -> bool:
        """Whether a training run, ONNX export or pre-annotation of the project is queued or running.

        Args:
            project_id: id of the project.

        Returns:
            ``True`` when the project has an active job.
        """
        return bool(self._jobs.active(project_id))

    def recover(self, others: Mapping[str, Restorer] | None = None) -> None:
        """At startup: what was waiting goes back in line in its old order; what was running was interrupted.

        The order is the one ``queue.json`` kept (:meth:`Scheduler.saved`), across projects and kinds of
        work; runs, pre-annotations and exports whose store says queued but that the file does not list (a
        lost file, an older version) follow, oldest first. Runs left running fail with ``interrupted`` and
        can be resumed (#321); pre-annotations and exports left running fail the same way and can be asked
        again. Workers still running after an abrupt stop of the server (a crash, a closed console) are
        stopped first, so a resumed run never shares its device with them (#812); then the temporary folders
        they left are removed (a folder whose worker could not be stopped is kept). A failing step is
        logged and skipped: it never stops the app from starting.

        Args:
            others: how to queue again the saved jobs of the rest of the app, by kind (``analyze``,
                ``video_task``...); saved jobs of other kinds are dropped.
        """
        try:
            if self.tmp_root.exists():
                for leftover in list(self.tmp_root.iterdir()):
                    if orphans.free_folder(leftover):  # a worker left running by a crash is stopped first
                        _remove_tree(leftover)
        except OSError:
            LOG.exception("Could not clean the temporary training folder")
        try:
            project_ids = list(self._project_ids())
        except Exception:  # noqa: BLE001 - startup must go on
            LOG.exception("Could not list the projects to recover")
            return
        pending: list[QueueKey] = []
        for project_id in project_ids:
            pending.extend(self._recover_tools(project_id))
        for project_id in project_ids:
            try:
                store = self.store(project_id)
                for number in store.numbers():  # oldest first
                    try:
                        pending.extend(self._recover_run(store, project_id, store.get(number)))
                    except Exception:  # noqa: BLE001 - one broken run must not stop the others
                        LOG.exception("Could not recover run %s of project %s", number, project_id)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not recover the runs of project %s", project_id)
        restorers = dict(others or {})
        for entry in self._jobs.scheduler.saved():
            if entry.get("status") != QUEUED:
                continue
            key = saved_key(entry)
            try:
                if key is not None and key in pending:
                    pending.remove(key)
                    self._requeue(key)
                elif key is None and str(entry.get("kind")) in restorers:
                    restorers[str(entry.get("kind"))](entry)
            except Exception:  # noqa: BLE001 - one job must not stop the others
                LOG.exception("Could not queue the saved job %s again", entry.get("id"))
        for key in pending:
            try:
                self._requeue(key)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not queue %s again", key)

    def _requeue(self, key: QueueKey) -> None:
        """Queue again a run, pre-annotation or export its store says is queued.

        Args:
            key: ``(kind, project id, number, format)``.
        """
        kind, project_id, number, fmt = key
        if kind == "training":
            self.enqueue(project_id, number)
        elif kind == "preannotate":
            self.enqueue_preannotation(project_id, number)
        else:
            self._submit_export(project_id, number, fmt)

    def _recover_run(self, store: RunStore, project_id: int, run: dict[str, Any]) -> list[QueueKey]:
        """Fail a run left running (and its unfinished children); report a queued one to be queued again.

        Args:
            store: runs of the project.
            project_id: id of the project.
            run: the run as stored.

        Returns:
            ``[("training", project_id, number, "")]`` when the run was queued, otherwise an empty list.
        """
        number = run["number"]
        if run["status"] == RUNNING:
            fields: dict[str, Any] = {}
            if run.get("children"):  # a composite run: its unfinished children were interrupted too
                fields["children"] = [
                    {**c, "status": FAILED, "error": "interrupted", "finished": now()}
                    if c.get("status") in (QUEUED, RUNNING)
                    else c
                    for c in run["children"]
                ]
            store.update(
                number,
                status=FAILED,
                error="interrupted",
                finished=now(),
                phase="",
                current=None,
                queue_position=None,
                **fields,
            )
        elif run["status"] == QUEUED:
            return [("training", project_id, number, "")]
        return []

    def _recover_tools(self, project_id: int) -> list[QueueKey]:
        """Pre-annotations and exports left running were interrupted; the queued ones are reported.

        Args:
            project_id: id of the project.

        Returns:
            The queued pre-annotations and exports, to be queued again (pre-annotations first, oldest first).
        """
        queued: list[QueueKey] = []
        try:
            pre = preannotate.PreannotationStore(self._project_dir(project_id))
            for run in sorted(pre.list(), key=lambda r: int(r["number"])):
                if run["status"] == RUNNING:
                    pre.update(run["number"], status=FAILED, error="interrupted", finished=now())
                elif run["status"] == QUEUED:
                    queued.append(("preannotate", project_id, int(run["number"]), ""))
        except Exception:  # noqa: BLE001
            LOG.exception("Could not recover the pre-annotations of project %s", project_id)
        try:
            models = ModelStore(self._project_dir(project_id))
            for card in models.list():
                for fmt, export in (card.get("exports") or {}).items():
                    status = (export or {}).get("status")
                    if status == RUNNING:
                        models.set_export(
                            card["number"], fmt, status=FAILED, error="interrupted", finished=now()
                        )
                    elif status == QUEUED:
                        queued.append(("export", project_id, int(card["number"]), str(fmt)))
        except Exception:  # noqa: BLE001
            LOG.exception("Could not recover the exports of project %s", project_id)
        return queued

    def cancel_job(self, job_id: str) -> bool:
        """Cancel one of the runner's jobs by its id (the global queue's cancel button).

        A training run, a pre-annotation or a tool queued with ``on_cancel`` (the similarity map) is cancelled
        as from its own page (its process is killed and its state updated); an export is asked to stop.

        Args:
            job_id: id of the job.

        Returns:
            True when the job is the runner's; False when the runner does not know it.
        """
        try:
            job = self._jobs.get(job_id)
        except KeyError:
            return False
        number = int(job.params.get("number", 0))
        with self._lock:
            on_cancel = self._tool_cancels.pop(job_id, None)
        if job.kind == "training":
            self.cancel(job.project_id, number)
        elif job.kind == "preannotate":
            self.cancel_preannotation(job.project_id, number)
        elif on_cancel is not None:
            on_cancel()  # a tool (the similarity map...): its owner kills the worker and records it
        else:
            self._jobs.cancel(job_id)
        return True

    def shutdown(self) -> None:
        """Stop the running processes and the queue; what was running is recorded as interrupted."""
        self._closing = True
        self._jobs.shutdown()
        with self._lock:
            procs = [*self._procs.values(), *self._export_procs.values()]
        for proc in procs:
            kill_tree(proc)

    # -- export of a saved model ---------------------------------------------

    def _export(self, project_id: int, number: int, fmt: str, progress: Progress) -> None:
        """Job of an export: set up the environment, run the export process and record the outcome.

        The result (done, cancelled or failed with a readable error) is written on the model card; the
        temporary folder and the half-written file are always removed.

        Args:
            project_id: id of the project.
            number: number of the saved model.
            fmt: export format.
            progress: progress handle of the job (checked for cancellation).
        """
        store = ModelStore(self._project_dir(project_id))
        try:
            store.set_export(number, fmt, status=RUNNING, started=now(), message="")
        except KeyError:
            return  # the model was deleted while waiting
        tmp: Path | None = None
        try:
            card = store.get(number)
            folder = store.path(number)
            part = (folder / EXPORT_FILES[fmt]).with_suffix(".part")
            config = RunConfig.from_yaml((folder / "config.yaml").read_text(encoding="utf-8"))
            model = get_model(card["model"])
            if model is None:
                raise RunnerError(f"Unknown model '{card['model']}'.")
            if fmt not in model.export_formats:
                raise RunnerError(
                    f"Export of {model.task_kind} models {COMES_LATER}: download the PyTorch weights."
                )
            worker = self._scripts(worker_key(model)).stem
            (folder / EXPORT_FILES[fmt]).unlink(missing_ok=True)  # an old export is not kept as the new one
            part.unlink(missing_ok=True)

            self.environment.ensure(
                [*model.packages, *EXTRA_PACKAGES, *EXPORT_PACKAGES[fmt]],
                progress.check,
                partial(_send_message, partial(store.set_export, number, fmt)),
            )
            progress.check()
            store.set_export(number, fmt, message="")
            self.tmp_root.mkdir(parents=True, exist_ok=True)
            tmp = Path(tempfile.mkdtemp(prefix=f"m{number}-{fmt}-", dir=self.tmp_root))
            spec = {
                "checkpoint": str((folder / "best.pt").resolve()),
                "output": str((folder / EXPORT_FILES[fmt]).resolve()),
                "format": fmt,
                "worker": worker,
                "task": model.task_kind,
                "build": {
                    "model": model.library_name,
                    "family": model.family,
                    "classes": list(card.get("classes") or []),
                    "params": config.effective_params(model),
                    "start": config.start,
                },
            }
            spec_file = tmp / "spec.json"
            spec_file.write_text(json.dumps(spec), encoding="utf-8")
            script = self._scripts(model.task_kind).parent / EXPORT_SCRIPT.name
            cmd = [str(self.environment.python()), str(script), str(spec_file)]
            info = self._run_export(project_id, number, fmt, cmd, tmp, folder / "export.log", progress)
            store.set_export(number, fmt, status=DONE, finished=now(), message="", **info)
        except Cancelled:
            self._drop_partial_export(store, number, fmt)
            store.set_export(number, fmt, status=CANCELLED, finished=now(), message="")
        except ModelNotFound:
            self._export_failed(store, number, fmt, "This model was deleted.")
        except FileNotFoundError:
            message = "A file of this model is missing (best.pt): save the training run as a model again."
            self._export_failed(store, number, fmt, message)
        except Exception as exc:  # noqa: BLE001 - shown to the person
            self._export_failed(store, number, fmt, str(exc) or type(exc).__name__)
        finally:
            self._drop_partial_export(store, number, fmt)
            if tmp is not None:
                _remove_tree(tmp)

    @staticmethod
    def _drop_partial_export(store: ModelStore, number: int, fmt: str) -> None:
        """Remove the half-written export file (before a status says the export is over).

        Args:
            store: models of the project.
            number: number of the saved model.
            fmt: export format.
        """
        try:
            (store.path(number) / EXPORT_FILES[fmt]).with_suffix(".part").unlink(missing_ok=True)
        except OSError:
            pass

    @staticmethod
    def _export_failed(store: ModelStore, number: int, fmt: str, message: str) -> None:
        """Remove the partial file and mark the export as failed (nothing is recorded if the model is gone).

        Args:
            store: models of the project.
            number: number of the saved model.
            fmt: export format.
            message: error to show.
        """
        TrainingRunner._drop_partial_export(store, number, fmt)
        try:
            store.set_export(number, fmt, status=FAILED, error=message, finished=now())
        except ModelNotFound:
            pass  # the model folder is gone: nothing to record

    def _preannotate(self, project_id: int, number: int, progress: Progress) -> None:
        """Job of a pre-annotation: check the model and project, predict, then write the labels.

        The confidence summary of each image is kept for active learning
        (:mod:`activelabel.active_learning.signals`).
        Nothing is written when the project's type or classes changed meanwhile. The outcome (done with
        counts, cancelled or failed with a readable error) is written on the pre-annotation run.

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.
            progress: progress handle of the job (checked for cancellation).
        """
        project_dir = self._project_dir(project_id)
        runs = preannotate.PreannotationStore(project_dir)
        try:
            run = runs.get(number)
        except preannotate.RunNotFound:
            run = None
        if run is None or run["status"] != QUEUED:  # deleted, or cancelled while waiting
            with self._lock:
                self._pre_jobs.pop((project_id, number), None)
            return
        runs.update(number, status=RUNNING, started=now(), phase="environment")
        tmp: Path | None = None
        try:
            predictor = self.predictor(project_id, int(run["model"]))
            project, kind, removed = predictor.project, predictor.kind, predictor.removed
            image_ids = preannotate.targets(project_dir, int(run["task"]), str(run["scope"]))
            if not image_ids:
                raise RunnerError("No image of this task needs pre-annotation now.")
            manifest = Manifest(project_dir)
            records = manifest.load()
            items = []
            for image_id in image_ids:
                path = manifest.file_path(records[image_id])
                if path is not None and path.exists():
                    items.append({"id": image_id, "path": str(path.resolve())})
            if not items:
                raise RunnerError("None of the images of this task could be read.")

            update = partial(_send_message, partial(runs.update, number))
            self.environment.ensure([*predictor.packages, *EXTRA_PACKAGES], progress.check, update)
            progress.check()
            runs.update(number, phase="predicting", message="", total=len(items), done=0)
            self.tmp_root.mkdir(parents=True, exist_ok=True)
            tmp = Path(tempfile.mkdtemp(prefix=f"p{number}-", dir=self.tmp_root))
            # a run stored before the settings existed has only its threshold: the defaults for the rest
            stored = run.get("options")
            options = preannotate_options.resolve(
                kind, stored if stored is not None else {"confidence": float(run["threshold"])}
            )
            keep = run.get("classes")
            device = str(run.get("device") or "auto")
            spec = self.prediction_spec(predictor, items, options, keep, device, run.get("prompts"))
            spec_file = tmp / "spec.json"
            spec_file.write_text(json.dumps(spec), encoding="utf-8")
            events = _PredictionEvents(
                runs,
                number,
                progress,
                len(items),
                float(options.get("min_region", preannotate.MIN_REGION)),
                float(options.get("simplify", preannotate.SIMPLIFY)),
            )
            script = self._scripts(kind).parent / PREDICT_SCRIPT.name
            cmd = [str(self.environment.python()), str(script), str(spec_file)]
            log_file = project_dir / "preannotations" / f"p{number}.log"
            log_file.parent.mkdir(parents=True, exist_ok=True)
            self._run_export(
                project_id, number, "predict", cmd, tmp, log_file, progress, events, "pre-annotation"
            )
            now_project = self._project(project_id)  # it may have been edited while the model ran
            if now_project.task is not project.task or list(now_project.classes) != list(project.classes):
                raise RunnerError(
                    "The project's type or classes changed while the pre-annotation was running: "
                    "nothing was written. Run it again."
                )
            counts: dict[str, Any] = dict(
                preannotate.apply_predictions(
                    project_dir, now_project, events.predictions, str(run["scope"]), keep
                )
            )
            counts["unreadable"] = len(events.unreadable)
            counts["removed_classes"] = removed  # classes of the model the project does not have
            signals.save(project_dir, number, kind, options.get("confidence"), events.signals)
            runs.update(number, status=DONE, finished=now(), phase="", done=len(items), counts=counts)
        except Cancelled:
            runs.update(number, status=CANCELLED, finished=now(), phase="")
        except ModelNotFound:
            runs.update(number, status=FAILED, error="This model was deleted.", finished=now(), phase="")
        except FileNotFoundError:
            message = "A file of this model is missing (best.pt): save the training run as a model again."
            runs.update(number, status=FAILED, error=message, finished=now(), phase="")
        except Exception as exc:  # noqa: BLE001 - shown to the person
            runs.update(number, status=FAILED, error=str(exc) or type(exc).__name__, finished=now(), phase="")
        finally:
            with self._lock:
                self._pre_jobs.pop((project_id, number), None)
            if tmp is not None:
                self._record_downloads(lambda **f: runs.update(number, **f), tmp)

    def predictor(self, project_id: int, model_number: int, checking: bool = False) -> Predictor:
        """A saved model of a project, checked for making predictions on the project's images now.

        Args:
            project_id: id of the project.
            model_number: number of the saved model.
            checking: for the check run of an own model (#728): it may have no kind of task, mapping or
                successful check yet.

        Returns:
            The model, its kind of task and the classes of the model the project no longer has.

        Raises:
            ModelNotFound: unknown model.
            RunnerError: a public model gone from the catalogue, an unknown model, a kind not supported,
                a model whose labels do not fit the project, no class in common or another skeleton, or an
                own model that is not ready (see ``own_models.blocker``).
        """
        project_dir = self._project_dir(project_id)
        models = ModelStore(project_dir)
        card = models.get(model_number)
        folder = models.path(model_number)
        if card.get("source") == "own":
            return self._own_predictor(project_id, card, folder, checking)
        public = get_public(str(card.get("public") or "")) if card.get("source") == "public" else None
        if card.get("source") == "public" and public is None:
            raise RunnerError("This public model is no longer in the catalogue.")
        model = None if public else get_model(card["model"])
        if public is None and model is None:
            raise RunnerError(f"Unknown model '{card['model']}'.")
        kind = public.task_kind if public else model.task_kind  # type: ignore[union-attr]
        if model is not None and (model.family == "ultralytics" or kind not in preannotate.KINDS):
            raise RunnerError(f"Pre-annotation with {kind} models {COMES_LATER}.")
        project = self._project(project_id)
        if not preannotate.fits(kind, project.task):
            raise RunnerError(f"This model makes {kind} labels, but the project is now {project.task.value}.")
        if public is not None and public.open_vocabulary and not project.classes:
            raise RunnerError("The project has no class for this open-vocabulary model to look for.")
        model_classes = list(card.get("classes") or [])
        removed = [c for c in model_classes if c not in project.classes]
        if model_classes and len(removed) == len(model_classes):
            raise RunnerError(
                f"None of the classes of this model is in the project (any more): {', '.join(removed[:5])}."
            )
        expected_points, have_points = card.get("num_keypoints"), preannotate.project_keypoints(project_dir)
        if kind == "keypoints" and expected_points and have_points and expected_points != have_points:
            raise RunnerError(
                f"This model finds {expected_points} keypoints per object, but the labels of the "
                f"project have {have_points}: use a model trained on this skeleton."
            )
        packages = public.packages if public else model.packages  # type: ignore[union-attr]
        return Predictor(card, folder, public, model, kind, project, removed, tuple(packages))

    def _own_predictor(
        self, project_id: int, card: dict[str, Any], folder: Path, checking: bool
    ) -> Predictor:
        """An own model (#728), checked for predicting on the project's images.

        Args:
            project_id: id of the project.
            card: the model's card.
            folder: the model's folder.
            checking: for its check run (see :meth:`predictor`).

        Returns:
            The model, its card filled with what its files told (``own_models.effective``).

        Raises:
            RunnerError: not ready to pre-annotate (outside a check), a kind of task that does not fit the
                project (``own_model_obb_project`` for oriented boxes outside a segmentation project), or no
                class of its mapping left in the project.
        """
        reason = "" if checking else blocker(card)
        if reason:
            raise RunnerError(f"This own model is not ready to pre-annotate ({reason}): check it first.")
        full = effective(card)
        kind = str(full.get("task_kind") or "")
        project = self._project(project_id)
        if kind == "obb" and not preannotate.fits(kind, project.task):
            raise RunnerError(
                "This model gives oriented boxes (OBB): they are written as four-point polygons, which only "
                "a segmentation project keeps.",
                "own_model_obb_project",
            )
        if kind and not preannotate.fits(kind, project.task):
            raise RunnerError(f"This model makes {kind} labels, but the project is now {project.task.value}.")
        removed = [] if checking else [c for c in full.get("classes") or [] if c not in project.classes]
        if full.get("classes") and len(removed) == len(full["classes"]):
            raise RunnerError(
                f"None of the classes of this model is in the project (any more): {', '.join(removed[:5])}."
            )
        model = get_model(str(full.get("model") or "")) if full.get("format") == "checkpoint" else None
        return Predictor(full, folder, None, model, kind, project, removed, own_packages(full), checking)

    def prediction_spec(
        self,
        predictor: Predictor,
        items: list[dict[str, str]],
        options: dict[str, Any],
        keep: Any,
        device: str,
        prompts: dict[str, list[str]] | None = None,
    ) -> dict[str, Any]:
        """What the prediction worker (``predict.py``) reads.

        Args:
            predictor: the checked model (:meth:`predictor`).
            items: ``[{"id", "path"}]`` of the images to predict.
            options: inference settings (``preannotate_options.resolve``; ``confidence`` is the threshold,
                absent for a regression model).
            keep: the classes to keep (None: every class; regression: the targets).
            device: ``auto``, ``cpu``, ``cuda:N`` or ``mps``.
            prompts: the texts an open-vocabulary model looks for, per class (recorded by the run; a class
                without texts is looked for by its name).

        Returns:
            The spec (``spec.json``); the ``public`` part of an open-vocabulary model (#625) has the
            ``queries`` (the texts to look for: the names of the project's classes to keep, or their texts)
            and ``query_classes`` (the class of each text, which its objects are written with); that of a
            public classification or semantic segmentation network (#728) has the ``build`` the
            classification or segmentation worker reads (``PublicModel.build``).
        """
        card = predictor.card
        spec: dict[str, Any] = {
            "task": predictor.kind,
            "classes": list(card.get("classes") or []),
            "threshold": float(options.get("confidence", 0.0)),  # a regression model has no confidence
            "options": options,
            "keep": keep,
            "model": f"m{card['number']}",
            "items": items,
            "device": device,
        }
        if predictor.kind == "keypoints":  # a flip test-time augmentation swaps left and right points (#325)
            schema = predictor.project.keypoint_schema()
            spec["flip_pairs"] = preannotate_options.flip_pairs(schema, card.get("num_keypoints"))
        if card.get("source") == "own":
            spec["own"] = self._own_spec(predictor)
        elif predictor.public is not None:
            spec["public"] = {
                "builder": predictor.public.builder,
                "categories": list(predictor.public.categories),
                "mapping": dict(card.get("mapping") or {}),
                "task": predictor.public.task_kind,
            }
            build = predictor.public.build()  # a network of the catalogue with its published weights (#728)
            if build:
                spec["public"]["build"] = build
            if predictor.public.open_vocabulary:  # the classes to look for, by name or by their texts (#625)
                pairs = [
                    (text, c)
                    for c in predictor.project.classes
                    if keep is None or c in keep
                    for text in (prompts or {}).get(c) or [c]
                ]
                spec["public"]["queries"] = [text for text, _ in pairs]
                spec["public"]["query_classes"] = [c for _, c in pairs]
        else:
            model = predictor.model
            assert model is not None
            config = RunConfig.from_yaml((predictor.folder / "config.yaml").read_text(encoding="utf-8"))
            spec["checkpoint"] = str((predictor.folder / "best.pt").resolve())
            spec["worker"] = self._scripts(model.task_kind).stem
            spec["build"] = {
                "model": model.library_name,
                "family": model.family,
                "classes": list(card.get("classes") or []),
                "params": config.effective_params(model),
                "start": config.start,
            }
        return spec

    def _own_spec(self, predictor: Predictor) -> dict[str, Any]:
        """The ``own`` part of the prediction spec of an own model (see ``workers/own_model.py``).

        Args:
            predictor: the checked own model (its card already filled by ``own_models.effective``).

        Returns:
            Its format, file or Hub id, settings and mapping (``None`` while it is checked); a checkpoint of a
            known architecture also has the ``worker`` and ``build`` that rebuild the network.
        """
        card = predictor.card
        name = card.get("file")
        own: dict[str, Any] = {
            "format": card["format"],
            "path": str((predictor.folder / name).resolve()) if name else None,
            "hub": card.get("hub"),
            "task": predictor.kind,
            "categories": list(card.get("categories") or []),
            "input": dict(card.get("input") or {}),
            "num_keypoints": card.get("num_keypoints"),
            "mapping": None if predictor.checking else dict(card.get("mapping") or {}),
        }
        model = predictor.model
        if model is not None and model.task_kind == predictor.kind:
            params = {p.name: p.default for p in model.param_specs()}
            params["image_size"] = int(own["input"].get("size") or model.image_size)
            own["worker"] = self._scripts(model.task_kind).stem
            own["build"] = {
                "model": model.library_name,
                "family": model.family,
                "params": params,
                "start": "scratch",
            }
        return own

    def predict(
        self,
        project_id: int,
        predictor: Predictor,
        items: list[dict[str, str]],
        options: dict[str, Any],
        device: str,
        progress: Progress,
        events: Callable[[dict[str, Any]], None],
        log_file: Path,
        tell: Callable[[str], None],
        logits: bool = False,
        worker: str = "predict",
    ) -> None:
        """Run a saved model on images in the training environment (label checks, #612; inside a job).

        Args:
            project_id: id of the project.
            predictor: the checked model (:meth:`predictor`).
            items: ``[{"id", "path"}]`` of the images.
            options: inference settings (``confidence`` is the lowest score kept).
            device: ``auto``, ``cpu``, ``cuda:N`` or ``mps``.
            progress: progress handle of the job (checked for cancellation; its process is killed).
            events: receives every JSON event of the worker (``prediction``, ``skipped``, ``progress``).
            log_file: file that receives the worker's output.
            tell: shows what the environment set-up is doing.
            logits: a classification model also sends its raw outputs (``logits`` of each prediction).
            worker: the name the process is known by, which :meth:`cancel_tool` kills: each kind of job has
                its own, so cancelling one never stops another job's worker.
        """
        self.environment.ensure([*predictor.packages, *EXTRA_PACKAGES], progress.check, tell)
        progress.check()
        self.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix=f"q{project_id}-", dir=self.tmp_root))
        try:
            spec = {**self.prediction_spec(predictor, items, options, None, device), "logits": logits}
            spec_file = tmp / "spec.json"
            spec_file.write_text(json.dumps(spec), encoding="utf-8")
            script = self._scripts(predictor.kind or "classification").parent / PREDICT_SCRIPT.name
            cmd = [str(self.environment.python()), str(script), str(spec_file)]
            log_file.parent.mkdir(parents=True, exist_ok=True)
            self._run_export(project_id, 0, worker, cmd, tmp, log_file, progress, events, "prediction")
        finally:
            _remove_tree(tmp)

    def _run_export(
        self,
        project_id: int,
        number: int,
        fmt: str,
        cmd: list[str],
        tmp: Path,
        log_file: Path,
        progress: Progress,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        what: str = "export",
    ) -> dict[str, Any]:
        """Run a tool process (export, pre-annotation); returns the ``done`` event's results.

        ``on_event`` receives every JSON event; ``prediction`` lines are not written to the log.

        Args:
            project_id: id of the project.
            number: number of the model (export) or of the pre-annotation run.
            fmt: export format, or ``"predict"`` for a pre-annotation (part of the process key).
            cmd: command line of the process.
            tmp: temporary folder (working directory and download cache).
            log_file: file that receives the process output.
            progress: progress handle of the job (checked for cancellation).
            on_event: function that receives every JSON event of the process.
            what: name of the process in the error message.

        Returns:
            The ``results`` of the ``done`` event.

        Raises:
            RunnerError: the process failed, reported an error (with its code, when it gave one) or ended
                without results.
            Cancelled: the job was cancelled (the process tree is killed).
        """
        key = (project_id, number, fmt)
        state: dict[str, Any] = {"results": None, "error": "", "tail": []}
        try:
            code = self._run_process(
                cmd, tmp, log_file, progress, self._export_procs, key, partial(_tool_line, state, on_event)
            )
        finally:
            with self._lock:
                self._export_procs.pop(key, None)
        if code != 0 or state["error"] or state["results"] is None:
            detail = f" Last output: {' | '.join(state['tail'])}" if state["tail"] else ""
            raise RunnerError(
                state["error"] or f"The {what} process stopped with code {code}.{detail}",
                state.get("error_code", ""),
                state.get("error_params"),
            )
        return dict(state["results"])

    def _run_process[K](
        self,
        cmd: list[str],
        tmp: Path,
        log_file: Path,
        progress: Progress,
        procs: dict[K, subprocess.Popen[str]],
        key: K,
        on_line: Callable[[str, IO[str]], None],
    ) -> int:
        """Run a worker or tool process and give each output line to ``on_line`` until the process ends.

        The process is registered in ``procs`` under ``key`` (so that it can be cancelled); the caller removes
        it when it needs to.

        Args:
            cmd: command line of the process.
            tmp: temporary folder (working directory and download cache).
            log_file: file that receives the process output (opened for appending).
            progress: progress handle of the job (checked for cancellation).
            procs: registry of the running processes.
            key: key of the process in ``procs``.
            on_line: function called with each line (without its line break) and the open log file.

        Returns:
            The exit code of the process.

        Raises:
            Cancelled: the job was cancelled (the process tree is killed).
        """
        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        with log_file.open("a", encoding="utf-8", errors="replace") as log:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                cwd=tmp,
                env={**os.environ, **download_env(tmp)},
                creationflags=creation,
            )
            orphans.record_worker(proc, tmp)
            with self._lock:
                procs[key] = proc
            lines: queue.Queue[str | None] = queue.Queue()

            assert proc.stdout is not None
            reader = threading.Thread(target=_pump_lines, args=(proc.stdout, lines), daemon=True)
            reader.start()
            try:
                while True:
                    progress.check()
                    try:
                        line = lines.get(timeout=self._poll)
                    except queue.Empty:
                        continue
                    if line is None:
                        break
                    on_line(line.rstrip("\r\n"), log)
                code = proc.wait()
                progress.check()  # a cancelled job also ends its pipe: do not report it as a failure
            except BaseException:
                kill_tree(proc)
                raise
            finally:
                reader.join(timeout=2)
        return code

    # -- one run -----------------------------------------------------------

    def _write_positions(self) -> None:
        """Write the queue position (from 1, in the run's device lane) on every run still waiting.

        Called after every change of the global queue; a run whose position did not change is not written.
        """
        with self._lock:
            waiting = [(key, self._job_ids.get(key)) for key in self._waiting]
        for key, job_id in waiting:
            position = self._jobs.scheduler.position(job_id) if job_id else None
            with self._lock:
                if position is None or self._positions.get(key) == position or key not in self._waiting:
                    continue
                self._positions[key] = position
            try:
                self.store(key[0]).update(key[1], queue_position=position)
            except (RunNotFound, KeyError):
                continue

    @staticmethod
    def _record_downloads(update: Callable[..., Any], tmp: Path) -> None:
        """Delete a job's temporary folder and record on the job what it had downloaded (``downloads``).

        Args:
            update: writes fields on the run or pre-annotation run.
            tmp: the temporary folder of the job.
        """
        report = downloads.clean(tmp, _remove_tree)
        try:
            update(downloads=report)
        except (KeyError, RunNotFound, preannotate.RunNotFound):
            pass  # the run was deleted meanwhile
        except Exception:  # noqa: BLE001 - the outcome of the job is already recorded
            LOG.exception("Could not record the downloads of %s", tmp.name)

    def _execute(self, key: tuple[int, int], progress: Progress) -> None:
        """Job of a training run: mark it running, call ``_run`` and record done, cancelled or failed.

        A run deleted or cancelled while waiting is skipped. The process and temporary folder are
        always released.

        Args:
            key: ``(project_id, run number)``.
            progress: progress handle of the job.
        """
        project_id, number = key
        store = self.store(project_id)
        with self._lock:
            if key in self._waiting:
                self._waiting.remove(key)
            self._positions.pop(key, None)
        try:
            waiting = store.get(number)["status"] == QUEUED
        except RunNotFound:
            waiting = False
        if not waiting:  # deleted, or cancelled while waiting
            with self._lock:
                self._job_ids.pop(key, None)
            return
        store.update(number, status=RUNNING, started=now(), queue_position=None, phase="environment")
        try:
            self._run(key, store, progress)
        except Cancelled:
            if self._closing:  # the app is stopping: the run was interrupted and can be resumed
                store.update(number, status=FAILED, error="interrupted", finished=now(), phase="")
            else:
                store.update(number, status=CANCELLED, finished=now(), phase="")
        except Exception as exc:  # noqa: BLE001 - shown to the person
            store.update(number, status=FAILED, finished=now(), phase="", **failure_fields(exc))
        else:
            alerts = quality_alerts(
                store.results(number),
                store.metrics(number),
                val_image_count(self._project_dir(project_id), store, number),
            )
            store.update(number, status=DONE, finished=now(), phase="", alerts=alerts)
        finally:
            with self._lock:
                self._procs.pop(key, None)
                self._job_ids.pop(key, None)
                tmp = self._tmp.pop(key, None)
            if tmp is not None:
                self._record_downloads(lambda **f: store.update(number, **f), tmp)

    def _run(self, key: tuple[int, int], store: RunStore, progress: Progress) -> None:
        """Prepare the environment and the temporary folder, then train (one training or the children).

        Args:
            key: ``(project_id, run number)``.
            store: runs of the project.
            progress: progress handle of the job.

        Raises:
            RunnerError: unknown or not yet supported model, or the dataset version was deleted.
        LicenceNotAccepted: the model's package needs a licence the person has not accepted (``ensure``).
        """
        project_id, number = key
        run_dir = store.path(number)
        config = store.config(number)
        models = run_models(config)
        model = models[config.model]
        scripts = {i: self._scripts(worker_key(m)) for i, m in models.items()}  # an unsupported one fails now
        script = scripts[config.model]

        env = self.environment
        packages = [p for m in models.values() for p in m.packages]  # every model of a grid: one install
        env.ensure(
            list(dict.fromkeys([*packages, *EXTRA_PACKAGES])),
            progress.check,
            partial(_report_step, store, number, progress),
        )
        progress.check()

        store.update(number, phase="preparing", message="")
        self.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix=f"r{number}-", dir=self.tmp_root))
        with self._lock:
            self._tmp[key] = tmp
        project_dir = self._project_dir(project_id)
        try:
            version = DatasetStore(project_dir).read(config.dataset)
        except (DatasetNotFound, KeyError):
            raise RunnerError("The data split version of this run was deleted.") from None
        installed = {k.lower(): v for k, v in env.installed().items()}
        store.update(
            number,
            device=env.device_info(),
            packages={k: installed[k] for k in PACKAGES_RECORDED if k in installed},
            activelabel_version=__version__,
            epoch=0,
            classes=list(version.get("classes") or []),
        )
        python = str(env.python())
        device = str(store.get(number).get("device_choice") or "auto")
        if config.is_composite():
            commands = {i: [python, str(path)] for i, path in scripts.items()}
            self._run_children(key, store, progress, config, models, version, commands, tmp, device)
            return
        spec = build_spec(project_dir, config, model, run_dir, version, device)
        run = store.get(number)
        if run.get("resume"):
            if spec["digest"] != run.get("digest"):
                raise RunnerError(
                    "The configuration or the data of this run changed since it stopped: start a new run.",
                    "resume_config_changed",
                )
            spec["resume"] = True
        store.update(number, resume=False, digest=spec["digest"])
        spec = tiling.cut(spec, tmp / "tiles", progress.check)  # tiles of large photos (#331), when asked
        spec_file = tmp / "spec.json"
        spec_file.write_text(json.dumps(spec), encoding="utf-8")
        store.update(
            number,
            epochs=spec["params"]["epochs"],
            augmentations=spec["augmentations"],
            resize=spec["params"]["resize"],
            **({"tiling": spec["tiling"]} if "tiling" in spec else {}),
        )
        progress.check()
        store.update(number, phase="training")
        clock = EpochClock(int(spec["params"]["epochs"]))
        clock.report(progress)
        target = _Target(run_dir, run_dir / "log.txt", lambda **f: store.update(number, **f), clock)
        self._train(key, target, progress, [python, str(script), str(spec_file)], tmp, spec)

    def _run_children(
        self,
        key: tuple[int, int],
        store: RunStore,
        progress: Progress,
        config: RunConfig,
        models: dict[str, ModelSpec],
        version: dict[str, Any],
        commands: dict[str, list[str]],
        tmp: Path,
        device: str = "auto",
    ) -> None:
        """Train every child of a grid or all-folds run, then rank them and keep the best weights.

        Each child has its spec (and tiles) in ``tmp/<id>``, but all of them run in ``tmp`` itself, the
        download cache of the run, so the pretrained weights are downloaded once and reused. After each
        child only the weights of the best child so far are kept, with those of the combination in progress
        (:meth:`_keep_best_weights`). A failed child
        is recorded and the others still train, unless the failure would repeat in all of them
        (:func:`stops_grid`): the children left are then ``skipped`` and the run fails with the child's
        code. A cancellation marks the remaining children cancelled and propagates. Either way the children
        that finished are ranked (a partial ranking, :meth:`_finish_partial`) first.

        Args:
            key: ``(project_id, run number)``.
            store: runs of the project.
            progress: progress handle of the job.
            config: configuration of the composite run.
            models: catalogue entry of each model the run trains, by id (several when the grid varies the
                model, #730).
            version: the dataset version.
            commands: worker command of each model without the spec file (the spec of each child is
                appended).
            tmp: temporary folder of the run.
            device: the device the run asked for.

        Raises:
            Cancelled: the job was cancelled.
            RunnerError: every child failed, or one failure stopped the grid.
        """
        project_id, number = key
        run_dir = store.path(number)
        metric = config.metric or models[config.model].default_metric()
        n_folds = len(version.get("folds") or []) if config.fold == "all" else 1
        children = config.children(len(version.get("folds") or []))
        entries = [child_entry(config, child, i, n_folds) for i, child in enumerate(children)]
        store.update(number, children=entries, trainings=len(entries), phase="training")
        planned = [int(child.effective_params(models[child.model])["epochs"]) for child in children]
        clock = EpochClock(sum(planned))
        clock.report(progress)
        log_file = run_dir / "log.txt"
        for i, child in enumerate(children):
            try:
                progress.check()
            except Cancelled:  # cancelled between two children: the rest never start
                for j in range(i, len(entries)):
                    store.update_child(number, j, status=CANCELLED, finished=now())
                self._finish_partial(store, number, metric, n_folds)
                raise
            cid = entries[i]["id"]
            child_dir = run_dir / cid
            child_dir.mkdir(parents=True, exist_ok=True)
            (child_dir / "config.yaml").write_text(child.to_yaml(), encoding="utf-8", newline="\n")
            with log_file.open("a", encoding="utf-8") as log:
                log.write(f"== {cid}: {_describe(entries[i])} ==\n")

            prepared = False
            try:
                model = models[child.model]
                spec = build_spec(self._project_dir(project_id), child, model, child_dir, version, device)
                spec_dir = tmp / cid
                spec_dir.mkdir(parents=True, exist_ok=True)
                spec = tiling.cut(spec, spec_dir / "tiles", progress.check)
                spec_file = spec_dir / "spec.json"
                spec_file.write_text(json.dumps(spec), encoding="utf-8")
                epochs = spec["params"]["epochs"]
                store.update_child(
                    number,
                    i,
                    top={
                        "current": cid,
                        "phase": "training",
                        "epoch": 0,
                        "epochs": epochs,
                        "step": None,
                        "steps": None,
                    },
                    status=RUNNING,
                    started=now(),
                    epochs=epochs,
                    augmentations=spec["augmentations"],
                    resize=spec["params"]["resize"],
                    **({"tiling": spec["tiling"]} if "tiling" in spec else {}),
                )
                target = _Target(child_dir, log_file, partial(_update_child, store, number, i), clock)
                prepared = True
                # the run's folder is the cache and working folder of every child: one download per run
                self._train(key, target, progress, [*commands[child.model], str(spec_file)], tmp, spec)
            except Cancelled:
                for j in range(i, len(entries)):
                    store.update_child(number, j, status=CANCELLED, finished=now())
                self._finish_partial(store, number, metric, n_folds)
                raise
            except Exception as exc:  # noqa: BLE001 - the other children still train, unless it stops the grid
                failure = failure_fields(exc)
                message = failure["error"]
                run = store.update_child(number, i, status=FAILED, finished=now(), **failure)
                with log_file.open("a", encoding="utf-8") as log:
                    log.write(f"{cid} failed: {message}\n")
                if stops_grid(failure, prepared, run["children"][:i]):
                    self._stop_grid(store, number, i, log_file)
                    self._finish_partial(store, number, metric, n_folds)
                    raise RunnerError(
                        f"The grid stopped at {cid}, the trainings left would fail the same way: {message}",
                        failure["error_code"],
                        failure["error_params"],
                    ) from exc
            else:
                store.update_child(number, i, status=DONE, finished=now())
            finally:
                clock.ended(planned[i])
            self._keep_best_weights(store, number, metric, n_folds)
        self._finish_children(store, number, metric, n_folds)

    @staticmethod
    def _stop_grid(store: RunStore, number: int, index: int, log_file: Path) -> None:
        """Mark the children after ``index`` as never started (``skipped``) and record where the grid stopped.

        Args:
            store: runs of the project.
            number: number of the run.
            index: position of the child whose failure stops the grid.
            log_file: the run's log.
        """
        entries = store.get(number).get("children") or []
        for j in range(index + 1, len(entries)):
            store.update_child(number, j, status=SKIPPED)
        cid = entries[index]["id"]
        store.update(number, stopped_at=cid, current=None)
        with log_file.open("a", encoding="utf-8") as log:
            log.write(f"grid stopped at {cid}: {len(entries) - index - 1} trainings not started\n")

    @staticmethod
    def _rank_so_far(
        store: RunStore, number: int, metric: str, n_folds: int
    ) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any] | None], dict[str, Any]]:
        """Rank the children of a run as they are now (:func:`rank_children`).

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.

        Returns:
            The ``children`` of ``run.json``, the results of each one (``None`` unless it is done) and the
            summary of the ranking.
        """
        entries = store.get(number).get("children") or []
        results = {
            e["id"]: (store.results(number, e["id"]) if e["status"] == DONE else None) for e in entries
        }
        return entries, results, rank_children(entries, results, metric, n_folds)

    @staticmethod
    def _drop_weights(run_dir: Path, entries: list[dict[str, Any]], keep: set[str]) -> None:
        """Delete the weights (``*.pt``) of the children not in ``keep`` (B6 of #732: up to 100 files).

        Args:
            run_dir: folder of the run.
            entries: the ``children`` of ``run.json``.
            keep: ids of the children whose weights stay.
        """
        for entry in entries:
            if entry["id"] not in keep:
                for weights in (run_dir / entry["id"]).glob("*.pt"):
                    weights.unlink(missing_ok=True)

    def _keep_best_weights(self, store: RunStore, number: int, metric: str, n_folds: int) -> None:
        """After a child: keep the weights of the best child so far and of the combination in progress.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
        """
        entries, _, summary = self._rank_so_far(store, number, metric, n_folds)
        keep = {row_id for row in summary["ranking"] if not row["closed"] for row_id in row["children"]}
        if summary["best_child"] is not None:
            keep.add(summary["best_child"])
        self._drop_weights(store.path(number), entries, keep)

    def _finish_partial(self, store: RunStore, number: int, metric: str, n_folds: int) -> None:
        """Rank the children that finished before a cancellation or an early stop and drop the other weights.

        It never raises: a failure here is logged, and the cancellation or failure of the run goes on.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
        """
        try:
            self._finish_children(store, number, metric, n_folds, partial=True)
        except Exception:  # noqa: BLE001 - the run still ends cancelled or failed
            LOG.exception("Could not rank the finished trainings of run %s", number)

    def _finish_children(
        self, store: RunStore, number: int, metric: str, n_folds: int, partial: bool = False
    ) -> None:
        """Rank the combinations; copy the best child's curves, results and weights to the run.

        Only the best child keeps weights, in the run's folder: those of every child are deleted. A
        ``partial`` ranking (a cancelled run, or a grid that stopped early) is marked ``partial`` in
        ``results.json``; only a closed combination can be its best, and it may have none.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
            partial: the run did not train every child.

        Raises:
            RunnerError: no child finished (not for a ``partial`` ranking).
        """
        run_dir = store.path(number)
        entries, results, summary = self._rank_so_far(store, number, metric, n_folds)
        best_id = summary["best_child"]
        if best_id is not None:
            best_dir = run_dir / best_id
            for name in ("metrics.jsonl", "best.pt", "last.pt"):
                if (best_dir / name).exists():
                    shutil.copy2(best_dir / name, run_dir / name)
        self._drop_weights(run_dir, entries, set())
        if best_id is None and not partial:
            failed = [e for e in entries if e.get("error")]
            first = failed[0] if failed else {}
            raise RunnerError(
                "Every training of this run failed" + (f": {first['error']}" if failed else "."),
                str(first.get("error_code") or ""),
                first.get("error_params"),
            )
        best_results = (results[best_id] or {}) if best_id is not None else {}
        extra = {"partial": True} if partial else {}
        write_json(run_dir / "results.json", {**best_results, **summary, "metric": metric, **extra})
        if best_id is None:
            store.update(number, current=None)
            return
        store.update(
            number,
            current=None,
            best={
                "epoch": best_results.get("best_epoch"),
                "value": summary["best_value"],
                "best_fold_value": summary["best_fold_value"],
            },
            best_child=best_id,
        )

    def _train(
        self,
        key: tuple[int, int],
        target: _Target,
        progress: Progress,
        cmd: list[str],
        tmp: Path,
        spec: dict[str, Any],
    ) -> None:
        """Run one worker process, handle its events and write ``results.json``.

        Args:
            key: ``(project_id, run number)`` (the process is registered under it).
            target: where this training writes its files and status.
            progress: progress handle of the job.
            cmd: command line of the worker, including the spec file.
            tmp: temporary folder (working directory and download cache).
            spec: the spec given to the worker (``metric`` selects the validation key).

        Raises:
            RunnerError: the process failed, reported an error or ended without results.
        """
        run_dir = target.dir
        metric_key = selection_key(spec["metric"])
        state: dict[str, Any] = {"results": None, "error": "", "last": 0.0, "warnings": []}
        handle = partial(self._handle, target=target, progress=progress, metric_key=metric_key, state=state)
        code = self._run_process(cmd, tmp, target.log, progress, self._procs, key, handle)
        if code != 0 or state["error"]:
            raise RunnerError(
                state["error"] or f"The training process stopped with code {code}.",
                state.get("error_code", ""),
                state.get("error_params"),
            )
        if state["results"] is not None:
            write_json(run_dir / "results.json", state["results"])
        if not (run_dir / "results.json").exists():
            raise RunnerError("The training process ended without results.")

    def _handle(
        self,
        text: str,
        log: IO[str],
        target: _Target,
        progress: Progress,
        metric_key: str,
        state: dict[str, Any],
    ) -> None:
        """Handle one output line of the worker: a JSON event, or plain text that goes to the log.

        Args:
            text: the line without its line break.
            log: open log file.
            target: where this training writes its files and status.
            progress: progress handle of the job.
            metric_key: key of the selection metric in ``epoch`` events.
            state: mutable state of the process (``results``, ``error`` with ``error_code`` and
                ``error_params``, ``last`` write time, ``warnings`` as ``{code, params, message}``,
                ``setup``: what the worker reported about how it trains, kept as ``setup`` in the status).
        """
        if not text.strip():
            return
        try:
            event = json.loads(text)
            if not isinstance(event, dict):
                raise ValueError
        except ValueError:
            log.write(text + "\n")
            log.flush()
            return
        kind = event.get("event")
        if kind == "log":
            log.write(str(event.get("message", "")) + "\n")
            log.flush()
        elif kind == "warning":
            entry = warning_entry(event)
            log.write("warning: " + entry["message"] + "\n")
            log.flush()
            if entry not in state["warnings"]:
                state["warnings"].append(entry)
                target.update(warnings=[dict(w) for w in state["warnings"]])
        elif kind == "progress":
            done, total = event.get("step"), event.get("steps")
            progress.update(message=event.get("phase"))  # the job counts epochs (EpochClock), not steps
            if time.monotonic() - state["last"] >= PROGRESS_EVERY:
                state["last"] = time.monotonic()
                target.update(
                    phase=event.get("phase") or "training",
                    epoch=event.get("epoch", 0),
                    step=done,
                    steps=total,
                )
        elif kind == "epoch":
            row = {k: v for k, v in event.items() if k not in ("event", "checkpoint")}
            with (target.dir / "metrics.jsonl").open("a", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(row) + "\n")
            fields: dict[str, Any] = {"epoch": row.get("epoch", 0), "step": None, "steps": None}
            if event.get("checkpoint"):  # last.pt holds this epoch: the run can resume after it
                fields["checkpoint_epoch"] = row.get("epoch", 0)
            if row.get("best"):
                fields["best"] = {"epoch": row.get("epoch"), "value": row.get(metric_key)}
            target.update(**fields)
            target.clock.epoch(progress, int(row.get("epoch") or 0))
            log.write(text + "\n")
            log.flush()
        elif kind == "resumed":
            _drop_metrics_after(target.dir / "metrics.jsonl", int(event.get("epoch") or 0))
            target.clock.resumed(progress, int(event.get("epoch") or 0))
            log.write(f"resumed after epoch {event.get('epoch')}\n")
            log.flush()
        elif kind == "setup":
            state["setup"] = {**state.get("setup", {}), **{k: v for k, v in event.items() if k != "event"}}
            target.update(setup=dict(state["setup"]))
            log.write("setup: " + json.dumps(state["setup"]) + "\n")
            log.flush()
        elif kind == "done":
            state["results"] = event.get("results")
        elif kind == "error":
            state["error"] = str(event.get("message", "error"))
            params = event.get("params")
            state["error_code"] = str(event.get("code") or "")
            state["error_params"] = dict(params) if isinstance(params, dict) else {}
            log.write(state["error"] + "\n")
            log.flush()
