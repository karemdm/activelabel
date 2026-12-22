"""Grad-CAM maps of a saved classification model (run by ActiveLabel in the training environment).

Usage: ``python gradcam.py spec.json``. The spec has ``checkpoint`` (``best.pt``), ``worker``
(``classification``) and ``build`` (as for the export: the network is rebuilt without pretrained weights and
the saved weights are loaded into it), ``classes``, ``layer`` (the target layer: a dotted attribute path of
the network, or ``forward_features`` for a timm network, whose features are the output of that method),
``items`` (``[{"id", "name", "path", "truth"}]``: ``truth`` is the class the image is labelled with, or
None), ``output_dir``, ``max_side``, ``count`` (how many images get maps at most, all when absent) and
``only_wrong`` (only the images the model gets wrong get maps: the others are read and passed over). It
runs on the CPU: a few images are explained at a time.

Each photo becomes the input by the resize policy the model was trained with; the gradient of a class's
logit weighs the channels of the target layer's output (their mean over the map), whose weighted sum, kept
above zero, is the map. It is taken back to the photo's coordinates (``fitting.unfit_map``: a centre crop
leaves the edges it cut empty), coloured and laid over the photo, at most ``max_side`` pixels on a side: one
picture for the predicted class and one for the labelled class when it is another.

Prints JSON lines on stdout: ``{"event": "progress"|"skipped"|"done"|"error", ...}``.
"""

from __future__ import annotations

import importlib
import json
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image, ImageOps

try:
    from activelabel.training.workers import fitting, parent_watch, safe_load
    from activelabel.training.workers.common import SpecError, emit, run
    from activelabel.training.workers.export_onnx import load_network
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    import safe_load  # type: ignore[no-redef]
    from common import SpecError, emit, run  # type: ignore[no-redef]
    from export_onnx import load_network  # type: ignore[no-redef]

FEATURES = "forward_features"  # the target of a timm network: the output of its feature extractor
ALPHA = 0.45  # weight of the map over the photo
MAX_SIDE = 448


def load_spec(path: str) -> dict[str, Any]:
    """Read and check the spec.

    Args:
        path: The spec file.

    Returns:
        The spec.

    Raises:
        SpecError: a required field is missing.
    """
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    missing = [
        k
        for k in ("checkpoint", "worker", "build", "classes", "layer", "items", "output_dir")
        if k not in spec
    ]
    if missing:
        raise SpecError(f"The spec lacks {', '.join(missing)}.")
    return spec


def module_at(model: Any, path: str) -> Any:
    """The sub-module of a network at a dotted path (a number is an index of a sequence).

    Args:
        model: The network.
        path: Its dotted path, such as ``layer4`` or ``features``.

    Returns:
        The sub-module.

    Raises:
        SpecError: the network has no such module.
    """
    found = model
    for part in path.split("."):
        found = found[int(part)] if part.lstrip("-").isdigit() else getattr(found, part, None)
        if found is None:
            raise SpecError(f"The network has no layer '{path}'.")
    return found


class Capture:
    """Keeps the output of the target layer, with its gradient, during one forward pass."""

    def __init__(self) -> None:
        """Nothing kept yet."""
        self.features: Any = None

    def __call__(self, module: Any, inputs: Any, output: Any) -> None:
        """Forward hook: keep the output and its gradient.

        Args:
            module: The target layer.
            inputs: Its inputs.
            output: Its output (N×C×H×W).
        """
        output.retain_grad()
        self.features = output


def scores_and_features(model: Any, layer: str, batch: Any) -> tuple[Any, Any]:
    """The logits of a batch and the target layer's output (kept for its gradient).

    Args:
        model: The network, in evaluation mode.
        layer: The target layer (``FEATURES`` for a timm network).
        batch: The input (1×3×S×S).

    Returns:
        ``(logits, features)``.

    Raises:
        SpecError: the target layer does not give a map (N×C×H×W).
    """
    if layer == FEATURES:
        features = model.forward_features(batch)
        features.retain_grad()
        logits = model.forward_head(features)
    else:
        capture = Capture()
        handle = module_at(model, layer).register_forward_hook(capture)
        try:
            logits = model(batch)
        finally:
            handle.remove()
        features = capture.features
    if features is None or features.dim() != 4:
        raise SpecError(f"The layer '{layer}' does not give a map of features.")
    return logits, features


def class_map(model: Any, layer: str, batch: Any, index: int) -> tuple[Any, list[float]]:
    """The Grad-CAM map of one class, 0..1, at the size of the target layer.

    Args:
        model: The network.
        layer: The target layer.
        batch: The input (1×3×S×S).
        index: The class.

    Returns:
        ``(map as a 1×1×h×w tensor, probabilities of every class)``.
    """
    model.zero_grad(set_to_none=True)
    logits, features = scores_and_features(model, layer, batch)
    logits[0, index].backward()
    weights = features.grad.mean(dim=(2, 3), keepdim=True)
    cam = torch.relu((weights * features).sum(dim=1, keepdim=True)).detach()
    top = float(cam.max())
    cam = cam / top if top > 0 else cam
    return cam, torch.softmax(logits.detach(), dim=1)[0].tolist()


def colour(cam: np.ndarray) -> np.ndarray:
    """A blue-to-red colouring of a map (blue low, green middle, red high).

    Args:
        cam: The map (H×W, 0..1).

    Returns:
        RGB values 0..255 (H×W×3, uint8).
    """
    red = np.clip(1.5 - np.abs(4 * cam - 3), 0, 1)
    green = np.clip(1.5 - np.abs(4 * cam - 2), 0, 1)
    blue = np.clip(1.5 - np.abs(4 * cam - 1), 0, 1)
    return (np.stack([red, green, blue], axis=-1) * 255).astype(np.uint8)


def overlay(photo: Any, cam: Any, size: int, policy: str, max_side: int) -> Any:
    """The map taken back to the photo and laid over it.

    Args:
        photo: The photo (PIL, RGB, EXIF rotation applied).
        cam: The map (1×1×h×w, 0..1).
        size: Side of the model's input.
        policy: The resize policy the photo became the input by.
        max_side: Longest side of the picture.

    Returns:
        The picture (PIL, RGB).
    """
    scale = min(1.0, max_side / max(photo.width, photo.height))
    grid = (max(1, round(photo.width * scale)), max(1, round(photo.height * scale)))
    full = torch.nn.functional.interpolate(cam, size=(size, size), mode="bilinear", align_corners=False)
    shown = fitting.unfit_map(full, photo.width, photo.height, size, policy, grid)[0, 0].clamp(0, 1).numpy()
    base = np.asarray(photo.resize(grid, Image.Resampling.BILINEAR), dtype=np.float32)
    mixed = base * (1 - ALPHA) + colour(shown).astype(np.float32) * ALPHA
    return Image.fromarray(mixed.clip(0, 255).astype(np.uint8))


def explain(spec: dict[str, Any]) -> dict[str, Any]:
    """Draw the maps of every item.

    Args:
        spec: The job spec (see the module docstring).

    Returns:
        ``{"images": [{"id", "name", "predicted", "score", "truth", "files"}], "unreadable"}`` (``files`` by
        ``predicted`` and ``truth``).
    """
    # never weights_only=False: best.pt may come from an imported package (#1658)
    checkpoint = safe_load.load_checkpoint(spec["checkpoint"])
    model = load_network(spec, checkpoint)
    worker = importlib.import_module(spec["worker"])
    params = spec["build"].get("params") or {}
    size = int(checkpoint.get("image_size") or params.get("image_size") or 224)
    policy = str(checkpoint.get("resize") or fitting.LEGACY_RESIZE)
    transform = worker.eval_transform(
        size, policy, checkpoint.get("mean") or worker.MEAN, checkpoint.get("std") or worker.STD
    )
    classes, layer = list(spec["classes"]), str(spec["layer"])
    out = Path(spec["output_dir"])
    out.mkdir(parents=True, exist_ok=True)
    max_side = int(spec.get("max_side") or MAX_SIDE)
    images: list[dict[str, Any]] = []
    unreadable = 0
    only_wrong = bool(spec.get("only_wrong"))
    limit = int(spec.get("count") or len(spec["items"]))
    for step, item in enumerate(spec["items"], start=1):
        if len(images) >= limit:
            break
        try:
            with Image.open(item["path"]) as img:
                photo = ImageOps.exif_transpose(img).convert("RGB")
        except (OSError, ValueError):
            unreadable += 1
            emit("skipped", id=item["id"], message="unreadable")
            continue
        batch = transform(photo).unsqueeze(0)
        if only_wrong and not mistaken(model, batch, item.get("truth"), classes):
            emit("progress", step=step, steps=len(spec["items"]))
            continue
        images.append(item_maps(model, layer, batch, photo, item, classes, out, (size, policy, max_side)))
        emit("progress", step=step, steps=len(spec["items"]))
    return {"images": images, "unreadable": unreadable}


def mistaken(model: Any, batch: Any, truth: Any, classes: list[str]) -> bool:
    """Whether the model predicts another class than the one an image is labelled with.

    Args:
        model: The network.
        batch: The input of the photo.
        truth: The labelled class, or None.
        classes: The model's classes.

    Returns:
        True when the image is labelled with one of the classes and the model predicts another one.
    """
    if truth not in classes:
        return False
    with torch.no_grad():
        return int(model(batch)[0].argmax()) != classes.index(truth)


def item_maps(
    model: Any,
    layer: str,
    batch: Any,
    photo: Any,
    item: dict[str, Any],
    classes: list[str],
    out: Path,
    fit: tuple[int, str, int],
) -> dict[str, Any]:
    """The pictures of one image: the predicted class, and the labelled one when it is another.

    Args:
        model: The network.
        layer: The target layer.
        batch: The input of the photo.
        photo: The photo.
        item: ``{"id", "name", "path", "truth"}``.
        classes: The model's classes.
        out: Folder of the pictures.
        fit: ``(input side, resize policy, longest side of a picture)``.

    Returns:
        ``{"id", "name", "predicted", "score", "truth", "files"}`` (``files`` by ``predicted`` and
        ``truth``).
    """
    logits = model(batch).detach()[0]
    best = int(logits.argmax())
    files: dict[str, str] = {}
    wanted = [("predicted", best)]
    truth = item.get("truth")
    if truth in classes and classes.index(truth) != best:
        wanted.append(("truth", classes.index(truth)))
    score = 0.0
    for name, index in wanted:
        cam, probabilities = class_map(model, layer, batch, index)
        score = score or probabilities[best]
        file = f"{item['id']}_{name}.jpg"
        overlay(photo, cam, *fit).save(out / file, quality=88)
        files[name] = file
    if "truth" not in files and truth == classes[best]:
        files["truth"] = files["predicted"]
    return {
        "id": item["id"],
        "name": item.get("name") or item["id"],
        "predicted": classes[best],
        "score": round(score, 4),
        "truth": truth,
        "files": files,
    }


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    torch.set_grad_enabled(True)
    return run(argv, load_spec, explain)


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
