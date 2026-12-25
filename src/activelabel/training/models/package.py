"""The package of a saved model: a zip with its weights and everything the card knows (#889).

A package is the model's folder made portable: the card (``model.json``, with the SHA-256 of every weights
and export file), the configuration it was trained with, its results, the training environment, a short
``README.txt`` and the files themselves. It is what another workspace needs to use the model with the same
classes, resize and tiling, and to know where it came from.
"""

from __future__ import annotations

import json
import os
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from activelabel import __version__
from activelabel.core.storage import RUN_CONFIG_FILE, RUN_RESULTS_FILE, file_sha256, now
from activelabel.training.models.store import EXPORT_FILES, WEIGHTS, ModelError, ModelStore
from activelabel.training.runs.store import ENVIRONMENT_FILE

#: Version of the layout of a package (``package.format_version`` of its ``model.json``).
PACKAGE_FORMAT = 1
CARD_FILE = "model.json"
README_FILE = "README.txt"
#: Files of the model folder besides the weights and the exports, packed when they exist.
EXTRA_FILES = (RUN_CONFIG_FILE, "grid.yaml", RUN_RESULTS_FILE, ENVIRONMENT_FILE)
#: Fields of the card that describe the model in this workspace only (not carried).
LOCAL_FIELDS = ("number", "current", "export_formats", "check")
#: What a model of each kind returns for an image (for ``README.txt``).
OUTPUTS = {
    "classification": "one class with a score per image",
    "detection": "boxes, each with a class and a score",
    "instance": "one mask per object, each with a class and a score",
    "semantic": "a class for each pixel",
    "keypoints": "boxes with their keypoints, each with a class and a score",
    "regression": "one number per target",
}


def packable(card: dict[str, Any]) -> bool:
    """Whether a model can be packed: it has trained weights of its own.

    Args:
        card: the model's card.

    Returns:
        False for a public model (no weights here) and an own model (kept as it was sent); True otherwise.
    """
    return card.get("source") not in ("public", "own")


def _input_lines(card: dict[str, Any]) -> list[str]:
    """What turns a photo into the model's input: its side and normalization, as the exports recorded them.

    Args:
        card: the card of the package.

    Returns:
        Two lines of ``README.txt``.
    """
    exports = [entry for entry in (card.get("exports") or {}).values() if isinstance(entry, dict)]
    size = next((e["image_size"] for e in exports if e.get("image_size")), None)
    side = (
        f"{size}x{size} pixels"
        if size
        else "the side it was trained with (image_size in best.pt, imgsz in train_args for Ultralytics)"
    )
    policy = card.get("resize") or "as in config.yaml"
    yolo = any(e.get("exporter") == "ultralytics" for e in exports)
    if policy == "letterbox":  # the bands are part of what the network learned on (workers/fitting.py)
        policy += (
            f" (the photo centered, the bands filled with {'gray 114' if yolo else 'RGB 124, 116, 104'})"
        )
    norm = next(((e["mean"], e.get("std") or []) for e in exports if isinstance(e.get("mean"), list)), None)
    if yolo:
        values = "RGB values 0..1, no mean or std."
    elif norm is not None and norm[0]:
        values = f"RGB values 0..1, then (value - mean) / std per channel: mean {norm[0]}, std {norm[1]}."
    elif norm is not None:
        values = "RGB values 0..1: the network normalizes them itself."
    else:
        values = "RGB values 0..1, then the mean and std of best.pt (keys mean and std), when it has them."
    return [f"Input: an RGB image resized to {side} with the resize policy {policy}.", f"Values: {values}"]


def _readme(card: dict[str, Any]) -> str:
    """The short text that says what goes in and what comes out.

    Args:
        card: the card of the package.

    Returns:
        The text of ``README.txt``.
    """
    kind = str(card.get("task_kind") or "")
    lines = [
        f"ActiveLabel model package: {card.get('model')} ({kind}).",
        "",
        f"Classes, in this order: {', '.join(card.get('classes') or []) or '-'}",
        *_input_lines(card),
    ]
    if card.get("tiling"):
        lines.append(f"Tiling: {json.dumps(card['tiling'], sort_keys=True)}.")
    lines += [
        f"Output: {OUTPUTS.get(kind, 'see config.yaml')}.",
    ]
    if "onnx" in (card.get("exports") or {}):
        lines.append(
            "model.onnx metadata: classes (the names) and output_classes (the name of each class "
            "index the network outputs; background, when present, is index 0)."
        )
    lines += [
        "",
        "Files: model.json (the card), config.yaml and results.json (training), environment.txt "
        "(the packages it was trained with), best.pt (PyTorch weights) and the exports, when present.",
        "SHA-256 of every weights file: see sha256 in model.json.",
    ]
    return "\n".join(lines) + "\n"


def _card_for(store: ModelStore, number: int, folder: Path, files: list[str]) -> dict[str, Any]:
    """The card as it goes in the package: no local fields, a hash for each file, the finished exports only.

    Args:
        store: the models of the project.
        number: number of the model.
        folder: its folder.
        files: names of the weights and export files that are packed.

    Returns:
        The card, with ``sha256`` and ``exports.<format>.sha256`` filled for the packed files.
    """
    card = {k: v for k, v in store.get(number).items() if k not in LOCAL_FIELDS}
    card["sha256"] = file_sha256(folder / WEIGHTS)
    exports = {}
    for fmt, name in EXPORT_FILES.items():
        if name in files:
            exports[fmt] = {
                **((card.get("exports") or {}).get(fmt) or {}),
                "status": "done",
                "sha256": file_sha256(folder / name),
            }
    card["exports"] = exports
    card["package"] = {"format_version": PACKAGE_FORMAT, "created": now(), "activelabel_version": __version__}
    return card


def build_package(store: ModelStore, number: int, target: Path) -> None:
    """Write the package of a model as a zip.

    Args:
        store: the models of the project.
        number: number of the model.
        target: the zip to write (replaced when it exists).

    Raises:
        ModelNotFound: unknown model.
        ModelError: ``model_not_packable`` for a public or own model, ``model_file_missing`` without weights.
    """
    card = store.get(number)
    if not packable(card):
        raise ModelError("model_not_packable", "Only a model trained here can be packed with its lineage.")
    folder = store.path(number)
    if not (folder / WEIGHTS).exists():
        raise ModelError("model_file_missing", "This file does not exist (export the model first).")
    exports = [n for n in EXPORT_FILES.values() if (folder / n).exists()]
    packed = _card_for(store, number, folder, [WEIGHTS, *exports])
    with zipfile.ZipFile(target, "w", zipfile.ZIP_STORED, allowZip64=True) as archive:
        archive.writestr(CARD_FILE, json.dumps(packed, indent=1))
        archive.writestr(README_FILE, _readme(packed))
        for name in (*EXTRA_FILES, WEIGHTS, *exports):
            if (folder / name).exists():
                archive.write(folder / name, name)


def write_temp(store: ModelStore, number: int) -> Path:
    """Write the package of a model to a temporary file next to the models (to send it as a download).

    Args:
        store: the models of the project.
        number: number of the model.

    Returns:
        The path of the zip; the caller removes it with :func:`discard` once it is sent.

    Raises:
        ModelNotFound: unknown model.
        ModelError: the model cannot be packed (see :func:`build_package`).
    """
    store.dir.mkdir(parents=True, exist_ok=True)
    handle, name = tempfile.mkstemp(prefix=".package-", suffix=".zip", dir=store.dir)
    os.close(handle)
    target = Path(name)
    try:
        build_package(store, number, target)
    except BaseException:
        discard(target)
        raise
    return target


def discard(path: Path) -> None:
    """Remove a temporary package.

    Args:
        path: the zip written by :func:`write_temp`.
    """
    path.unlink(missing_ok=True)
