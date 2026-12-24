"""Preview of a run's augmentation (#966): random variants of one training image of a dataset version.

The training environment draws them with the workers' own code (``workers/augment_preview.py``), from the
same image item and the same resolved techniques a run of that model would get (:mod:`.spec`). It runs at
once, outside the queue, and stores nothing: no run, seed or queue changes.
"""

from __future__ import annotations

import base64
import json
import random
import tempfile
from pathlib import Path
from typing import Any

from activelabel.core.errors import CodedError
from activelabel.core.storage import RUN_SPEC_FILE
from activelabel.datasets.plan import common_count
from activelabel.images.manifest import Manifest
from activelabel.labels.keypoints import schema_for
from activelabel.training.catalog import augmentations
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.environment import shell
from activelabel.training.environment.packages import IMAGE_PACKAGES
from activelabel.training.environment.processes import FAMILY_WORKER_FILES, WORKERS_DIR
from activelabel.training.runs.spec import augment_item

PREVIEW_SCRIPT = WORKERS_DIR / "augment_preview.py"
#: Packages the preview needs in the training environment.
PACKAGES = IMAGE_PACKAGES
COUNT = 6
MAX_SIDE = 384
TIMEOUT = 180  # seconds: the first import of torch can be slow
MAX_TRIES = 200  # images looked at for one with usable labels


class PreviewError(CodedError):
    """The preview cannot be drawn (a coded, readable error)."""


def train_ids(version: dict[str, Any]) -> list[str]:
    """The images a run of the version may train on (every fold of a cross-validation version).

    Args:
        version: the dataset version (``parts`` and maybe ``folds``).

    Returns:
        The image ids.
    """
    folds = version.get("folds")
    if folds:
        return [i for fold in folds for i in fold]
    return list((version.get("parts") or {}).get("train") or [])


def keypoint_count(version: dict[str, Any], model: ModelSpec) -> int | None:
    """The points of a pose, as a run counts them (None for the other kinds).

    Args:
        version: the dataset version (its ``labels``).
        model: catalogue entry of the model.

    Returns:
        The most frequent number of points, or None.
    """
    if model.task_kind != "keypoints":
        return None
    labels = version.get("labels") or {}
    return common_count(len(lb.get("keypoints") or []) for own in labels.values() for lb in own)


def pick_item(
    project_dir: Path, version: dict[str, Any], model: ModelSpec, seed: int, image: str | None = None
) -> tuple[str, dict[str, Any]]:
    """A training image with labels the model uses, and its spec item.

    Args:
        project_dir: folder of the project.
        version: the dataset version.
        model: catalogue entry of the model.
        seed: picks the image when ``image`` is not given or not usable.
        image: the image id to keep (the one of a previous preview).

    Returns:
        ``(image id, item)``, the item as a run's spec has it.

    Raises:
        PreviewError: ``augment_preview_no_image``: no training image has a usable label.
    """
    labels = version.get("labels") or {}
    ids = [i for i in train_ids(version) if labels.get(i)]
    random.Random(seed).shuffle(ids)
    if image in ids:
        ids.remove(image)
        ids.insert(0, image)
    manifest = Manifest(project_dir)
    records = manifest.load()
    classes, points = list(version["classes"]), keypoint_count(version, model)
    for image_id in ids[:MAX_TRIES]:
        record = records.get(image_id)
        if record is None or manifest.file_problem(record) is not None:
            continue
        path = str(manifest.file_path(record).resolve())
        item = augment_item(path, labels[image_id], classes, model, points)
        if item is not None and (item.get("objects") or "objects" not in item):
            return image_id, item
    raise PreviewError(
        "augment_preview_no_image", "No training image of this dataset version has a label the model uses."
    )


def techniques(
    version: dict[str, Any], model: ModelSpec, level: str, entries: list[dict[str, Any]] | None
) -> list[dict[str, Any]]:
    """The techniques a run of this model would apply, the keypoint flips with the version's pairs.

    Args:
        version: the dataset version (``keypoints``: its schema).
        model: catalogue entry of the model.
        level: the ``augmentation`` level (a preset or ``custom``).
        entries: the techniques of ``custom``.

    Returns:
        The resolved entries.

    Raises:
        AugmentationError: an invalid list, or a keypoint flip without pairs.
    """
    points = keypoint_count(version, model)
    pairs = schema_for(version.get("keypoints"), points)["flip_pairs"] if points else None
    return augmentations.resolve(level, entries, model.task_kind, pairs)


def worker_answer(stdout: str) -> dict[str, Any]:
    """The last ``done`` or ``error`` event the worker printed.

    Args:
        stdout: what the worker printed (one JSON object per line, maybe other lines too).

    Returns:
        The ``results`` of the ``done`` event.

    Raises:
        PreviewError: ``augment_preview_failed`` with the worker's message (or none when it said nothing).
    """
    for line in reversed(stdout.splitlines()):
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("event") == "done":
            return dict(event.get("results") or {})
        if isinstance(event, dict) and event.get("event") == "error":
            message = str(event.get("message") or "")
            raise PreviewError("augment_preview_failed", f"The preview failed: {message}", reason=message)
    raise PreviewError("augment_preview_failed", "The preview failed without a message.", reason="")


def preview(
    python: Path,
    project_dir: Path,
    version: dict[str, Any],
    model: ModelSpec,
    settings: dict[str, Any],
) -> dict[str, Any]:
    """Draw the preview in the training environment.

    Args:
        python: Python executable of the training environment.
        project_dir: folder of the project.
        version: the dataset version.
        model: catalogue entry of the model.
        settings: ``augmentation`` (level), ``augmentations`` (custom list or None), ``seed``, ``image``
            (an image id or None), ``image_size`` and ``resize`` (a classifier's input).

    Returns:
        ``{"image", "pictures", "objects", "skipped", "techniques"}``: the image id, the pictures as data
        URLs (the first unchanged), the objects left in each, the techniques not shown and those applied.

    Raises:
        PreviewError: a model that augments with its own code, no usable image, or the worker failed.
        AugmentationError: an invalid list of techniques.
    """
    if model.family in FAMILY_WORKER_FILES:
        raise PreviewError(
            "augment_preview_own_engine",
            "This model's library applies the augmentation with its own code: there is no preview.",
        )
    entries = techniques(version, model, settings["augmentation"], settings.get("augmentations"))
    seed = int(settings.get("seed") or 0)
    image_id, item = pick_item(project_dir, version, model, seed, settings.get("image"))
    with tempfile.TemporaryDirectory(prefix="activelabel-augment-") as tmp:
        out = Path(tmp)
        spec = {
            "kind": model.task_kind,
            "item": item,
            "classes": list(version["classes"]),
            "num_keypoints": keypoint_count(version, model) or 0,
            "augmentations": entries,
            "image_size": int(settings.get("image_size") or model.image_size),
            "resize": settings.get("resize") or "stretch",
            "count": COUNT,
            "seed": seed,
            "max_side": MAX_SIDE,
            "output_dir": str(out / "pictures"),
        }
        (out / RUN_SPEC_FILE).write_text(json.dumps(spec), encoding="utf-8")
        _, stdout = shell.capture([str(python), str(PREVIEW_SCRIPT), str(out / RUN_SPEC_FILE)], TIMEOUT)
        results = worker_answer(stdout)
        pictures = [
            "data:image/jpeg;base64,"
            + base64.b64encode((out / "pictures" / name).read_bytes()).decode("ascii")
            for name in results.get("files") or []
        ]
    return {
        "image": image_id,
        "pictures": pictures,
        "objects": results.get("objects") or [],
        "skipped": results.get("skipped") or [],
        "techniques": [e["name"] for e in entries],
    }
