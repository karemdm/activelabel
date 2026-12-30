"""The spec of a training run: built from the options, its digest and the check before a resume."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, CHECKPOINT, FAILED
from activelabel.datasets.plan import common_count
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.keypoints import schema_for, sigmas_for
from activelabel.labels.model import Label, geometry_problem
from activelabel.labels.tasks import Task
from activelabel.training.catalog import augmentations
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import TILE_PARAM_NAMES, ModelSpec, lower_is_better
from activelabel.training.environment.packages import PINNED_VERSIONS, normalize
from activelabel.training.environment.processes import NOT_SUPPORTED, RunConflict, RunnerError
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore

OBJECT_KINDS = ("detection", "instance", "keypoints", "semantic")
#: Packages besides ``PINNED_VERSIONS`` that a run records (an ``opencv-*`` distribution is recorded too).
EXTRA_RECORDED = ("pillow", "numpy")
#: Kinds of job of the runner (all heavy: each one waits for its device in the global queue).
RUNNER_KINDS = ("training", "preannotate", "export")
#: A job of the runner as it is put back in line: ``(kind, project id, number, export format or "")``.
QueueKey = tuple[str, int, int, str]
#: Status fields of a child that are also shown on the run itself (progress of the current child).
TOP_FIELDS = ("phase", "epoch", "step", "steps", "message")
#: Spec keys that do not define the training (a resumed run may differ in them).
DIGEST_SKIPS = ("output_dir", "device", "resume", "digest")
#: Options added after runs could be resumed: at the model's default they stay out of the digest, so a run
#: stopped before they existed still resumes.
LATER_OPTIONS = (
    "accumulate",
    "grad_clip",
    "ema",
    "sampling",
    "deterministic",
    "fold_epoch",
    *TILE_PARAM_NAMES,
)
#: Statuses of a run that can be resumed.
RESUMABLE = (FAILED, CANCELLED)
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


def recorded_packages(installed: Mapping[str, str]) -> dict[str, str]:
    """The packages of the training environment a run records for its reproducibility.

    Args:
        installed: ``{distribution name: version}`` of the environment.

    Returns:
        The installed ones among ``PINNED_VERSIONS``, Pillow, NumPy and OpenCV (any ``opencv-*``
        distribution), by lower-case name, in alphabetical order.
    """
    wanted = {*PINNED_VERSIONS, *EXTRA_RECORDED}
    found = {
        name.lower(): version
        for name, version in installed.items()
        if normalize(name) in wanted or normalize(name).startswith("opencv-")
    }
    return dict(sorted(found.items()))


def environment_text(installed: Mapping[str, str]) -> str:
    """The whole training environment as the lines of a ``pip freeze`` (``environment.txt`` of a run).

    Args:
        installed: ``{distribution name: version}`` of the environment.

    Returns:
        One ``name==version`` line per distribution, sorted by name; empty without packages.
    """
    lines = sorted((f"{name}=={version}" for name, version in installed.items()), key=str.lower)
    return "\n".join(lines) + "\n" if lines else ""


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
    except (KeyError, OSError, ValueError):  # DatasetNotFound is a KeyError
        return None
    folds = version.get("folds")
    if folds:
        return len(folds[config.fold if isinstance(config.fold, int) and config.fold < len(folds) else 0])
    return len((version.get("parts") or {}).get("val") or [])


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

    A box for detection, polygons (3 or more points each, with their holes) for instance segmentation (a box
    stands in for the polygon only in semantic segmentation), points for pose (all with ``keypoints`` points).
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
            rings = ("polygons", "holes")
            names = {"detection": ("bbox",), "instance": rings, "semantic": rings}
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
        model: catalog entry of the model.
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
    classes: list[str] = list(version["classes"])
    labels = version.get("labels") or {}
    expected_points = (
        common_count(len(lb.get("keypoints") or []) for own in labels.values() for lb in own)
        if model.task_kind == "keypoints"
        else None
    )
    parts = _version_parts(config, version)
    out_parts = _spec_parts(project_dir, parts, labels, classes, model, expected_points)
    extra = _object_extra(out_parts, model, version, expected_points)
    params = config.effective_params(model)
    spec = {
        **extra,
        "augmentations": _techniques(params, config, model, version, extra.get("num_keypoints", 0)),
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


def _version_parts(config: RunConfig, version: dict[str, Any]) -> dict[str, list[str]]:
    """The image ids of each part of the version, the folds of a cross-validation version resolved.

    Args:
        config: configuration of the single training (its ``fold`` picks the validation fold).
        version: the dataset version (``parts``, and ``folds`` when it has folds).

    Returns:
        ``{part name: image ids}``; with folds, ``val`` is the chosen fold and ``train`` the others.
    """
    parts: dict[str, list[str]] = {k: list(v) for k, v in (version.get("parts") or {}).items()}
    folds = version.get("folds")
    if folds:
        fold = config.fold if isinstance(config.fold, int) else 0
        parts["val"] = list(folds[fold])
        parts["train"] = [i for k, f in enumerate(folds) if k != fold for i in f]
    return parts


def _spec_parts(
    project_dir: Path,
    parts: dict[str, list[str]],
    labels: dict[str, list[dict[str, Any]]],
    classes: list[str],
    model: ModelSpec,
    expected_points: int | None,
) -> dict[str, list[dict[str, Any]]]:
    """The items of the train, validation and test parts, checked against the files of the project.

    Args:
        project_dir: folder of the project.
        parts: image ids of each part (:func:`_version_parts`).
        labels: labels of the version, per image id.
        classes: class names of the version (their index is the class index).
        model: catalog entry of the model.
        expected_points: keypoints per object of a keypoint model (None for other kinds).

    Returns:
        ``{part name: items}``, the items as :func:`build_spec` describes them.

    Raises:
        RunnerError: images no longer in the project or changed on disk, labels without the shape the model
            trains on, or an empty train or validation part.
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    out_parts: dict[str, list[dict[str, Any]]] = {}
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
            path = str(manifest.file_path(record).resolve())
            item = augment_item(path, labels.get(image_id) or [], classes, model, expected_points)
            if item is not None:
                items.append(item)
            elif model.task_kind in OBJECT_KINDS:
                unusable.append(image_id)
        out_parts[name] = items
    _check_items(out_parts, missing, changed, unusable, model)
    return out_parts


def augment_item(
    path: str, own: list[dict[str, Any]], classes: list[str], model: ModelSpec, expected_points: int | None
) -> dict[str, Any] | None:
    """The spec item of one image, or None when the image is left out.

    Args:
        path: absolute path of the image file.
        own: labels of the image.
        classes: class names of the version.
        model: catalog entry of the model.
        expected_points: keypoints per object of a keypoint model (None for other kinds).

    Returns:
        The item, or None for an image without a usable label. An object image without labels is kept
        (a background image); one whose labels give no object is None.
    """
    if model.task_kind in OBJECT_KINDS:
        objects = _objects(own, classes, model.task_kind, expected_points)
        if own and not objects:
            return None
        return {"path": path, "objects": objects}
    if model.task_kind == "regression":
        values = _values(own, classes)
        return {"path": path, "values": values} if any(v is not None for v in values) else None
    if not own or own[0].get("label") not in classes:
        return None
    return {"path": path, "label": classes.index(own[0]["label"])}


def _check_items(
    out_parts: dict[str, list[dict[str, Any]]],
    missing: int,
    changed: int,
    unusable: list[str],
    model: ModelSpec,
) -> None:
    """Refuse a version with images gone, changed or unusable, or an empty train or validation part.

    Args:
        out_parts: the items of each part.
        missing: images no longer in the project or on disk.
        changed: images changed on disk after they were imported.
        unusable: ids of images whose labels have no shape the model trains on.
        model: catalog entry of the model.

    Raises:
        RunnerError: the first problem found.
    """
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
            "version, which leaves such labels out.",
            "run_labels_unusable",
            {"count": len(unusable), "kind": model.task_kind, "examples": ", ".join(unusable[:3])},
        )
    if not out_parts["train"]:
        raise RunnerError("The training part has no labeled images.", "run_train_empty")
    if not out_parts["val"]:
        raise RunnerError(
            "The validation part has no labeled images: make a version with validation.", "run_val_empty"
        )


def _object_extra(
    out_parts: dict[str, list[dict[str, Any]]],
    model: ModelSpec,
    version: dict[str, Any],
    expected_points: int | None,
) -> dict[str, Any]:
    """The spec fields of an object model: the keypoint count and sigmas of a keypoint model.

    Args:
        out_parts: the items of each part.
        model: catalog entry of the model.
        version: the dataset version (``keypoints``: the schema of a pose version).
        expected_points: keypoints per object of a keypoint model (None for other kinds).

    Returns:
        ``num_keypoints`` and ``keypoint_sigmas`` for a keypoint model, else nothing.

    Raises:
        RunnerError: a train or validation part without objects, or keypoint labels without points.
    """
    extra: dict[str, Any] = {}
    if model.task_kind not in OBJECT_KINDS:
        return extra
    for name in ("train", "val"):
        if not any(i["objects"] for i in out_parts[name]):
            raise RunnerError(f"The {name} part has no labeled objects.", f"run_{name}_no_objects")
    if model.task_kind == "keypoints":
        extra["num_keypoints"] = expected_points or 0
        if not extra["num_keypoints"]:
            raise RunnerError("The labels have no keypoints.", "run_no_keypoints")
        # the OKS tolerance of each point in the keypoint mAP (#878)
        extra["keypoint_sigmas"] = sigmas_for(version.get("keypoints"), extra["num_keypoints"])
    return extra


def _techniques(
    params: dict[str, Any], config: RunConfig, model: ModelSpec, version: dict[str, Any], points: int
) -> list[Any]:
    """The augmentation techniques the worker applies, with the keypoint flip pairs checked.

    Args:
        params: the effective parameters of the run (``augmentation``: the preset level).
        config: configuration of the run (its chosen ``augmentations``).
        model: catalog entry of the model.
        version: the dataset version (``keypoints``: the schema whose left/right pairs are the default flip).
        points: keypoints per object (0 for other kinds).

    Returns:
        The resolved list of techniques.

    Raises:
        RunnerError: flip pairs that name a point the labels do not have.
    """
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
    return techniques


def check_resume(project_dir: Path, store: RunStore, number: int) -> dict[str, Any]:
    """Whether a run can be resumed now: a single run that stopped with a checkpoint and the same training.

    A paused run (#3435) can also resume without a checkpoint (paused before its first epoch ended): it then
    trains from the beginning, in the same run.

    Args:
        project_dir: folder of the project.
        store: runs of the project.
        number: number of the run.

    Returns:
        The spec the resumed training gets (``resume`` set when it goes on from a checkpoint).

    Raises:
        RunNotFound: unknown run.
        RunConflict: with the code ``run_not_resumable`` (not failed or canceled), ``resume_no_checkpoint``
            or ``resume_config_changed`` (HTTP 409).
        RunnerError: with the code ``resume_composite`` (a grid or all-folds run, HTTP 400).
    """
    run = store.get(number)
    if run["status"] not in RESUMABLE:
        raise RunConflict("Only a failed or canceled run can be resumed.", "run_not_resumable")
    config = store.config(number)
    if config.is_composite():
        raise RunnerError(f"Resuming a grid or all-folds run {NOT_SUPPORTED}.", "resume_composite")
    run_dir = store.path(number)
    kept = bool(run.get("checkpoint_epoch") and run.get("digest") and (run_dir / CHECKPOINT).exists())
    if not kept and not run.get("paused"):
        raise RunConflict("This run has no checkpoint to resume from.", "resume_no_checkpoint")
    changed = "The configuration or the data of this run changed since it stopped: start a new run."
    model = get_model(config.model)
    try:
        if model is None:
            raise RunnerError(f"Unknown model '{config.model}'.")
        version = DatasetStore(project_dir).read(config.dataset)
        spec = build_spec(
            project_dir, config, model, run_dir, version, str(run.get("device_choice") or "auto")
        )
    except (RunnerError, KeyError):  # DatasetNotFound is a KeyError
        raise RunConflict(changed, "resume_config_changed") from None
    if kept and spec["digest"] != run["digest"]:
        raise RunConflict(changed, "resume_config_changed")
    return {**spec, "resume": kept}
