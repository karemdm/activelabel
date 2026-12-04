"""Models trained elsewhere (#728): opened safely and run like the models trained here (training environment).

``predict.py`` uses this module when its spec has ``own``: ``format`` (``checkpoint``, ``ultralytics``,
``onnx`` or ``hf``), ``path`` (the file, or the Hugging Face folder) or ``hub`` (a Hugging Face Hub id),
``task`` (the kind of task; empty when not known yet), ``categories`` (the model's categories in the order of
its outputs; empty when not known yet), ``input`` (``size``, ``mean``, ``std``, ``resize``), ``num_keypoints``
and, for a checkpoint, ``worker`` and ``build`` (as for a model trained here: ``build_model`` of that worker
builds it).

The files come from a person and are untrusted, so nothing in them is run:

- a PyTorch file is opened with ``torch.load(weights_only=True)`` (tensors and plain containers only), a
  ``.safetensors`` file by safetensors;
- an Ultralytics checkpoint holds the network object: the names it needs are listed first
  (``torch.serialization.get_unsafe_globals_in_checkpoint``) and only network layer classes of
  ``ultralytics.nn`` and ``torch.nn`` (and numpy's scalar types) are allowed; any other name refuses the file,
  which is then opened with ``weights_only=True`` and those classes allowed;
- an ONNX file runs in onnxruntime with its CPU (or CUDA) provider and no custom operator library;
- a Hugging Face model is read by ``transformers`` with ``use_safetensors=True`` and
  ``trust_remote_code=False``.

:func:`open_model` reads the model and reports what it found in it (:attr:`Opened.found`: kind of task,
categories, input size, the architecture a checkpoint saved by ActiveLabel names...). When something it needs
is still unknown (a bare ``state_dict`` names no architecture) it lists it in :attr:`Opened.needs` and nothing
runs.

Every engine (:class:`YoloEngine`, :class:`OnnxEngine`, :class:`BoxesEngine`, :class:`HfEngine`) answers
``run(image)`` like the code of ``predict.py`` for the models trained here: ``probabilities`` (and ``logits``)
for a classifier; ``boxes`` (photo pixels ``[x1, y1, x2, y2]``), ``labels`` (from 1: the position of the
category plus one), ``scores``, ``keypoints`` and ``masks`` for a detector, and also ``polygons`` (the four
corners of each oriented box, photo pixels; ``boxes`` then hold those corners) for an oriented-box (OBB)
model; ``classes_map`` (category position plus one, 0 for nothing), ``confidence``, ``logits`` and ``shown``
for semantic segmentation (the last two let a test-time augmentation average the logits of the photo and of
its mirror image, #325).

An ONNX file is read by the layout of its outputs (:func:`onnx_layout`): an Ultralytics export (its metadata
names the task and the categories); the raw YOLO output ``(1, 4 + C (+ 32 mask coefficients), anchors)``,
with the mask prototypes ``(1, 32, h, w)`` as a second output for segmentation; the ``boxes``, ``labels`` and
``scores`` (and ``masks`` or ``keypoints``) of a torchvision-style detector, as ActiveLabel exports them; one
``(N, C)`` output of classification scores, or one ``(N, C, H, W)`` of semantic segmentation. Any other
layout is refused with the list of these.

A detection checkpoint of Ultralytics also runs with Ultralytics' own test-time augmentation
(``augment=True``: flips and scales) when :attr:`YoloEngine.augment` is set (:func:`native_augment` tells
whether the network has it).
"""

from __future__ import annotations

import ast
import importlib
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers import options
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    import options  # type: ignore[no-redef]
try:
    from activelabel.training.workers import tiles
except ImportError:  # run as a script in the training environment: the sibling file
    import tiles  # type: ignore[no-redef]

# Ultralytics must neither install nor download anything here, and the Hub's downloads go to the temporary
# folder
os.environ.setdefault("YOLO_AUTOINSTALL", "false")
os.environ.setdefault("YOLO_OFFLINE", "true")
os.environ.setdefault("HF_HOME", str(Path(os.environ.get("TMPDIR") or Path.cwd()) / "hf-cache"))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

try:
    import onnxruntime
except ImportError:  # optional: only ONNX models need it (installed with their first use)
    onnxruntime = None
try:
    import transformers
except ImportError:  # optional: only Hugging Face models need it
    transformers = None
try:
    from safetensors import safe_open
    from safetensors.torch import load_file as load_safetensors
except ImportError:  # optional: only .safetensors checkpoints need it
    safe_open = load_safetensors = None

#: Prefixes of the modules whose network layer classes an Ultralytics checkpoint may name.
LAYER_MODULES = ("ultralytics.nn.", "torch.nn.")
#: Other names an Ultralytics checkpoint may name: its settings namespace and numpy's scalar types.
PLAIN_GLOBALS = (
    "ultralytics.utils.IterableSimpleNamespace",
    "numpy.core.multiarray.scalar",
    "numpy._core.multiarray.scalar",
    "numpy.dtype",
)
#: Ultralytics network class (or task name of its settings and exports) → kind of task.
YOLO_TASKS = {
    "DetectionModel": "detection",
    "PoseModel": "keypoints",
    "ClassificationModel": "classification",
    "SegmentationModel": "instance",
    "OBBModel": "obb",
    "detect": "detection",
    "pose": "keypoints",
    "classify": "classification",
    "segment": "instance",
    "obb": "obb",
}
YOLO_SIZE = 640  # Ultralytics' default input side (classification: 224)
#: Suffix of the transformers class → kind of task.
HF_TASKS = {
    "ForImageClassification": "classification",
    "ForObjectDetection": "detection",
    "ForSemanticSegmentation": "semantic",
}
HF_AUTO = {
    "classification": "AutoModelForImageClassification",
    "detection": "AutoModelForObjectDetection",
    "semantic": "AutoModelForSemanticSegmentation",
}
STATE_KEYS = ("state_dict", "model_state_dict", "model", "ema")  # where checkpoints keep their weights
#: Settings a checkpoint saved by ActiveLabel carries next to its weights.
META_KEYS = ("model", "family", "classes", "image_size", "resize", "mean", "std", "num_keypoints", "task")
PROVIDERS = ("CUDAExecutionProvider", "CPUExecutionProvider")
MASK_SIDE = 512  # longer side of a semantic map sent back (predict.MAX_MASK_SIDE)
MASK_THRESHOLD = 0.5  # instance mask probability that counts as inside the object (predict.MASK_THRESHOLD)
MAX_MASKED = 300  # a YOLO segmentation model keeps its best candidates (Ultralytics' max_det) for the masks
MASK_CHUNK = 16  # masks brought back to the photo at once (bounds the memory of a run)
#: Output names of a torchvision-style detector exported to ONNX (``export_onnx.OUTPUTS``).
BOX_ROLES = ("boxes", "labels", "scores", "masks", "keypoints")
#: The ONNX layouts ActiveLabel reads (:func:`onnx_layout`) and the kind of task each tells first (an
#: Ultralytics export: the task of its metadata).
ONNX_LAYOUTS = {
    "ultralytics": "",
    "yolo": "detection",
    "boxes": "detection",
    "logits": "classification",
    "map": "semantic",
}
ONNX_UNKNOWN = (
    "ActiveLabel reads these ONNX layouts: an Ultralytics export; the raw YOLO output (1, 4 + C (+ 32), "
    "anchors), with the mask prototypes (1, 32, h, w) for segmentation; boxes, labels and scores (and masks "
    "or keypoints) of a torchvision-style detector; one (N, C) output of a classifier or one (N, C, H, W) of "
    "semantic segmentation."
)


@dataclass
class Opened:
    """A model read from its files, ready to run (or what is still missing).

    Attributes:
        kind: kind of task (``classification``, ``detection``, ``keypoints``, ``instance``, ``obb`` or
            ``semantic``).
        categories: the model's categories, in the order of its outputs.
        found: what the files say (reported to ActiveLabel as the ``inspected`` event).
        needs: settings still missing (``task_kind``, ``model``, ``categories``); nothing runs while any is.
        network: a torch network built by a training worker (checkpoint format).
        meta: settings of that network (``image_size``, ``resize``, ``mean``, ``std``), as a trained one's.
        worker: the training worker module that built it.
        engine: the engine of the other formats.
    """

    kind: str
    categories: list[str]
    found: dict[str, Any] = field(default_factory=dict)
    needs: list[str] = field(default_factory=list)
    network: Any = None
    meta: dict[str, Any] = field(default_factory=dict)
    worker: Any = None
    engine: Any = None


def _is_weights(value: Any) -> bool:
    """Whether a value is a mapping of names to tensors (a ``state_dict``).

    Args:
        value: anything read from a checkpoint.

    Returns:
        True for a non-empty dict whose values are all tensors.
    """
    return (
        isinstance(value, dict) and bool(value) and all(isinstance(v, torch.Tensor) for v in value.values())
    )


def unwrap(data: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    """The weights and the settings of a checkpoint read with ``weights_only``.

    Args:
        data: what ``torch.load`` gave: a ``state_dict``, or a dict holding one under ``state_dict``,
            ``model_state_dict``, ``model`` or ``ema`` (with settings next to it, like ActiveLabel's
            ``best.pt``).

    Returns:
        ``(state_dict, settings)``: the weights (a ``module.`` prefix of data-parallel training removed) and
        the settings of ``META_KEYS`` found next to them.

    Raises:
        ValueError: no weights were found.
    """
    if _is_weights(data):
        weights, meta = data, {}
    else:
        key = next((k for k in STATE_KEYS if isinstance(data, dict) and _is_weights(data.get(k))), None)
        if key is None:
            raise ValueError("No weights (state_dict) were found in this file.")
        weights, meta = data[key], {k: data[k] for k in META_KEYS if k in data and k != key}
    if all(k.startswith("module.") for k in weights):
        weights = {k[len("module.") :]: v for k, v in weights.items()}
    return weights, meta


def load_weights(path: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    """Read the weights of a ``checkpoint`` without running anything in it.

    Args:
        path: a ``.safetensors`` file, or a PyTorch file (opened with ``weights_only=True``).

    Returns:
        ``(state_dict, settings)`` (see :func:`unwrap`; a safetensors file's settings are its text metadata).

    Raises:
        ImportError: safetensors is missing for a ``.safetensors`` file.
        ValueError: no weights in the file, or the file holds something else than tensors and plain values.
    """
    if path.suffix == ".safetensors":
        if load_safetensors is None or safe_open is None:
            raise ImportError("safetensors is not installed in the training environment.")
        with safe_open(str(path), framework="pt") as handle:
            meta = dict(handle.metadata() or {})
        return load_safetensors(str(path)), {k: v for k, v in meta.items() if k in META_KEYS}
    try:
        data = torch.load(path, map_location="cpu", weights_only=True)
    except Exception as exc:  # noqa: BLE001 - an unpickling error says the file holds code or objects
        raise ValueError(
            "This file holds more than weights (Python objects or code), which are not opened. Save the "
            f"state_dict (or use safetensors). Detail: {str(exc).splitlines()[0][:300]}"
        ) from None
    return unwrap(data)


def outputs_hint(weights: dict[str, Any]) -> int | None:
    """How many outputs the head of a network has, read from the shape of its last layer.

    Args:
        weights: a ``state_dict``.

    Returns:
        The number of categories a torchvision detector predicts (without the background) or the output rows
        of the last 2-D or 4-D weight; ``None`` when there is none.
    """
    score = next((v for k, v in weights.items() if k.endswith("box_predictor.cls_score.weight")), None)
    if score is not None:
        return int(score.shape[0]) - 1
    last = [v for k, v in weights.items() if k.endswith(".weight") and v.dim() in (2, 4)]
    return int(last[-1].shape[0]) if last else None


def keypoints_hint(weights: dict[str, Any]) -> int | None:
    """Points per object of a torchvision keypoint detector, read from its keypoint head.

    Args:
        weights: a ``state_dict``.

    Returns:
        The number of keypoints, or ``None`` for another network.
    """
    head = next((v for k, v in weights.items() if k.endswith("kps_score_lowres.weight")), None)
    return int(head.shape[1]) if head is not None else None


def allowed_global(name: str) -> Any:
    """The object an Ultralytics checkpoint may name, or ``None`` when it may not.

    Args:
        name: ``module.Name`` as listed by ``torch.serialization.get_unsafe_globals_in_checkpoint``.

    Returns:
        A network layer class (a ``torch.nn.Module`` subclass) of ``ultralytics.nn`` or ``torch.nn``, or one
        of ``PLAIN_GLOBALS``; ``None`` for anything else (a function, another module...).
    """
    module_name, _, attribute = name.rpartition(".")
    if not module_name or not (name in PLAIN_GLOBALS or name.startswith(LAYER_MODULES)):
        return None
    try:
        found = getattr(importlib.import_module(module_name), attribute, None)
    except ImportError:
        return None
    if name in PLAIN_GLOBALS:
        return found
    return found if isinstance(found, type) and issubclass(found, torch.nn.Module) else None


def load_ultralytics(path: Path) -> dict[str, Any]:
    """Read an Ultralytics checkpoint, allowing only network layer classes (see the module docstring).

    Args:
        path: the ``.pt`` file.

    Returns:
        The checkpoint (``model`` or ``ema`` is the network).

    Raises:
        ValueError: the file names something that is not allowed, or holds no network.
    """
    names = torch.serialization.get_unsafe_globals_in_checkpoint(str(path))
    allowed = {name: allowed_global(name) for name in names}
    refused = sorted(name for name, found in allowed.items() if found is None)
    if refused:
        raise ValueError(
            "This file asks to load code that is not allowed (only network layers of Ultralytics and PyTorch "
            f"are): {', '.join(refused[:5])}."
        )
    with torch.serialization.safe_globals(list(allowed.values())):
        data = torch.load(path, map_location="cpu", weights_only=True)
    if not isinstance(data, dict) or not isinstance(data.get("ema") or data.get("model"), torch.nn.Module):
        raise ValueError("This is not an Ultralytics checkpoint: it holds no network.")
    return data


def _first_tensor(value: Any) -> Any:
    """The first tensor or array of a network's output (a tensor, or a tuple, list or dict holding one).

    Args:
        value: the output.

    Returns:
        The tensor (or array).

    Raises:
        ValueError: the output holds no tensor.
    """
    found = _tensors(value)
    if not found:
        raise ValueError("The model gave no output.")
    return found[0]


def _numpy(value: Any) -> Any:
    """A tensor or array as a float64 numpy array.

    Args:
        value: a torch tensor, a numpy array or nested lists.

    Returns:
        The numpy array.
    """
    return np.asarray(
        value.detach().cpu().numpy() if isinstance(value, torch.Tensor) else value, dtype="float64"
    )


def _tensors(value: Any) -> list[Any]:
    """Every tensor or array of a network's output, in order (nested tuples, lists and dicts opened).

    Args:
        value: the output.

    Returns:
        The tensors and arrays.
    """
    if isinstance(value, torch.Tensor | np.ndarray):
        return [value]
    items = (
        list(value.values()) if isinstance(value, dict) else value if isinstance(value, list | tuple) else []
    )
    return [found for item in items for found in _tensors(item)]


def yolo_rows(pred: Any, count: int, extra: int, threshold: float) -> tuple[Any, Any, Any, Any, bool]:
    """Candidates of a YOLO output above ``threshold`` (before NMS), in input pixels.

    Two layouts are read: one column per anchor ``(1, 4 + count + extra, anchors)`` with the box as centre,
    width and height and one score per category (YOLOv8, YOLO11), and one row per detection
    ``(1, n, 6 + extra)`` with four box values, the score and the category (end-to-end heads such as YOLO26:
    ``x1, y1, x2, y2``, or centre, width and height for oriented boxes). ``extra`` columns follow: keypoints
    (3 per point), mask coefficients or the angle of an oriented box.

    Args:
        pred: the output (tensor or array).
        count: number of categories.
        extra: columns after the box, the score(s) and the category.
        threshold: lowest score kept.

    Returns:
        ``(four box values (n, 4), categories from 0 (n,), scores (n,), extra columns (n, extra), centred)``:
        ``centred`` is True for the column layout (centre, width, height).

    Raises:
        ValueError: the output has neither layout.
    """
    array = _numpy(pred)
    array = array[0] if array.ndim == 3 else array
    if array.ndim == 2 and array.shape[0] == 4 + count + extra:
        rows = array.T
        scores_all = rows[:, 4 : 4 + count]
        labels, scores = scores_all.argmax(1), scores_all.max(1)
        four, rest, centred = rows[:, :4], rows[:, 4 + count :], True
    elif array.ndim == 2 and array.shape[1] == 6 + extra:
        four, scores, labels, rest = array[:, :4], array[:, 4], array[:, 5].astype(int), array[:, 6:]
        centred = False
    else:
        raise ValueError(
            f"The output {list(np.shape(pred))} is not that of a YOLO model with {count} categories."
        )
    keep = (scores >= threshold) & (labels >= 0) & (labels < count)
    return four[keep], labels[keep], scores[keep], rest[keep], centred


def corners_of(four: Any) -> Any:
    """Boxes ``[x1, y1, x2, y2]`` of boxes given as centre, width and height.

    Args:
        four: array ``(n, 4)`` of ``cx, cy, w, h``.

    Returns:
        The array ``(n, 4)`` of corners.
    """
    cx, cy, w, h = four[:, 0], four[:, 1], four[:, 2], four[:, 3]
    return np.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], 1).reshape(-1, 4)


def yolo_decode(
    pred: Any, count: int, points: int, threshold: float
) -> tuple[list[list[float]], list[int], list[float], list[list[list[float]]] | None]:
    """Detections of a YOLO output, in input pixels, above ``threshold`` (before NMS; see :func:`yolo_rows`).

    Args:
        pred: the output (tensor or array).
        count: number of categories.
        points: keypoints per object (0 without).
        threshold: lowest score kept.

    Returns:
        ``(boxes [x1, y1, x2, y2], labels from 1, scores, keypoints [x, y, visibility] or None)``.

    Raises:
        ValueError: the output is not that of a YOLO model with ``count`` categories.
    """
    four, labels, scores, rest, centred = yolo_rows(pred, count, points * 3, threshold)
    boxes = corners_of(four) if centred else four
    keypoints = rest.reshape(-1, points, 3).tolist() if points else None
    return boxes.tolist(), (labels + 1).tolist(), scores.tolist(), keypoints


def oriented_corners(four: Any, angles: Any) -> Any:
    """The four corners of oriented boxes (centre, width, height and angle, as Ultralytics' OBB models give).

    Args:
        four: array ``(n, 4)`` of ``cx, cy, w, h``.
        angles: array ``(n,)`` of angles in radians.

    Returns:
        Array ``(n, 4, 2)`` of the corners, in order around the box.
    """
    cos, sin = np.cos(angles)[:, None], np.sin(angles)[:, None]
    half_w, half_h = four[:, 2:3] / 2, four[:, 3:4] / 2
    dx = np.array([-1.0, 1.0, 1.0, -1.0])[None] * half_w
    dy = np.array([-1.0, -1.0, 1.0, 1.0])[None] * half_h
    xs = four[:, 0:1] + dx * cos - dy * sin
    ys = four[:, 1:2] + dx * sin + dy * cos
    return np.stack([xs, ys], -1).reshape(-1, 4, 2)


def find_protos(raw: Any, pred_shape: tuple[int, ...], count: int) -> Any:
    """The mask prototypes ``(1, k, h, w)`` of a YOLO segmentation output, ``k`` matching the predictions.

    Args:
        raw: the whole output of the network (the predictions first, the prototypes in it).
        pred_shape: shape of the predictions.
        count: number of categories.

    Returns:
        The prototypes (tensor or array).

    Raises:
        ValueError: no 4-D output has as many channels as the predictions have mask coefficients.
    """
    dims = pred_shape[1:] if len(pred_shape) == 3 else pred_shape
    for tensor in _tensors(raw)[1:]:
        k = int(tensor.shape[1]) if len(tensor.shape) == 4 else 0
        if k and (4 + count + k == dims[0] or 6 + k == dims[-1]):
            return tensor
    raise ValueError(
        "A YOLO segmentation model gives mask prototypes (1, 32, h, w) next to its detections "
        f"(1, 4 + {count} + 32, anchors): this output has none."
    )


def yolo_masks(
    coefficients: Any,
    protos: Any,
    boxes: Any,
    image_size: tuple[int, int],
    size: int,
    cut: float = MASK_THRESHOLD,
) -> list[Any]:
    """Boolean masks over the photo of YOLO mask coefficients (as Ultralytics: sigmoid, cut to the box).

    Args:
        coefficients: array ``(n, k)`` of the mask coefficients of each detection.
        protos: the prototypes ``(1, k, h, w)`` (or ``(k, h, w)``) of the input.
        boxes: array ``(n, 4)`` of the boxes ``[x1, y1, x2, y2]`` in input pixels.
        image_size: ``(width, height)`` of the photo.
        size: side of the letterboxed square input.
        cut: probability from which a pixel is inside the object.

    Returns:
        One 2-D boolean array per detection, the photo reduced to at most ``MASK_SIDE`` pixels on its
        longer side (``tiles.mask_step``).
    """
    width, height = image_size
    proto = torch.from_numpy(_numpy(protos).astype("float32"))
    k, ph, pw = proto.shape[-3:]
    flat = torch.from_numpy(np.asarray(coefficients, dtype="float32").reshape(-1, k)) @ proto.reshape(k, -1)
    logits = flat.reshape(-1, 1, ph, pw)
    step = tiles.mask_step(width, height)
    grid = (-(-width // step), -(-height // step))
    span = torch.arange(size, dtype=torch.float32) + 0.5
    edges = torch.from_numpy(np.asarray(boxes, dtype="float32").reshape(-1, 4))
    out: list[Any] = []
    for start in range(0, len(logits), MASK_CHUNK):
        part = torch.nn.functional.interpolate(
            logits[start : start + MASK_CHUNK], size=(size, size), mode="bilinear", align_corners=False
        ).sigmoid()
        box = edges[start : start + MASK_CHUNK]
        inside_x = (span[None] >= box[:, 0:1]) & (span[None] <= box[:, 2:3])
        inside_y = (span[None] >= box[:, 1:2]) & (span[None] <= box[:, 3:4])
        part = part * (inside_y[:, :, None] & inside_x[:, None, :])[:, None]
        back = options.unfit_map(part, width, height, size, "letterbox", grid)
        out += list((back[:, 0] > cut).numpy())
    return out


def _softmax(values: Any) -> Any:
    """Probabilities of a vector of scores (kept when it already is one).

    Args:
        values: 1-D array of logits or probabilities.

    Returns:
        The probabilities.
    """
    values = np.asarray(values, dtype="float64")
    if values.min() >= 0 and abs(values.sum() - 1.0) < 1e-3:
        return values
    shifted = np.exp(values - values.max())
    return shifted / shifted.sum()


def semantic_maps(logits: Any, shown: Any = None) -> dict[str, Any]:
    """Class map and confidence of per-pixel logits ``(1, C, h, w)`` already on the photo.

    Args:
        logits: the logits tensor.
        shown: boolean ``(h, w)`` array of the pixels the input showed, for an own model (its map then
            counts categories from 1, 0 for a pixel not shown); None for a model trained here, whose channel
            0 is the background (the map is the channel).

    Returns:
        ``classes_map`` and ``confidence`` as 2-D numpy arrays.
    """
    confidence, classes_map = torch.softmax(logits.float(), dim=1)[0].max(0)
    classes = classes_map.cpu().numpy()
    if shown is not None:
        classes = (classes + 1) * np.asarray(shown)
    return {"classes_map": classes, "confidence": confidence.cpu().numpy()}


def semantic_of(logits: Any, width: int, height: int, size: int, policy: str) -> dict[str, Any]:
    """Class map and confidence of per-category logits ``(1, C, h, w)`` of the input, over the photo.

    Args:
        logits: tensor of the network's output (any resolution: brought to the input side first).
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: the resize policy of the input.

    Returns:
        ``classes_map`` (category position plus one; 0 where the input did not show the photo) and
        ``confidence``, at most ``MASK_SIDE`` pixels on the longer side, with the ``logits`` on the photo and
        the ``shown`` pixels they come from (see :func:`semantic_maps`).
    """
    if tuple(logits.shape[-2:]) != (size, size):
        logits = torch.nn.functional.interpolate(
            logits, size=(size, size), mode="bilinear", align_corners=False
        )
    step = max(1, -(-max(width, height) // MASK_SIDE))
    grid = (-(-width // step), -(-height // step))
    back = options.unfit_map(logits.float(), width, height, size, policy, grid)
    shown = (
        options.unfit_map(torch.ones_like(logits[:, :1]).float(), width, height, size, policy, grid)[0, 0]
        > 0.5
    )
    shown_pixels = shown.cpu().numpy()
    return {"logits": back, "shown": shown_pixels, **semantic_maps(back, shown_pixels)}


def to_array(image: Any, size: int, policy: str, mean: Any, std: Any) -> Any:
    """The ``(1, 3, size, size)`` float32 input of a photo, normalised.

    Args:
        image: RGB PIL image.
        size: side of the square input.
        policy: resize policy.
        mean: per-channel mean (of values 0..1).
        std: per-channel standard deviation.

    Returns:
        The numpy array.
    """
    fitted = np.asarray(options.fit_image(image, size, policy), dtype="float32") / 255.0
    normalised = (fitted - np.asarray(mean, dtype="float32")) / np.asarray(std, dtype="float32")
    return np.ascontiguousarray(normalised.transpose(2, 0, 1)[None])


def native_augment(network: Any) -> bool:
    """Whether an Ultralytics network runs Ultralytics' own test-time augmentation (``augment=True``).

    Ultralytics flips and rescales the input of a detection network and merges the boxes before the NMS; other
    networks (classification, pose) and end-to-end heads (such as YOLO26) fall back to one plain run there,
    so ActiveLabel flips them itself.

    Args:
        network: the Ultralytics network object.

    Returns:
        True for a detection network without an end-to-end head.
    """
    layers = getattr(network, "model", None)
    head = layers[-1] if isinstance(layers, torch.nn.Sequential) and len(layers) else None
    end_to_end = bool(getattr(network, "end2end", False) or getattr(head, "end2end", False))
    return type(network).__name__ == "DetectionModel" and not end_to_end


class YoloEngine:
    """A YOLO network (an Ultralytics checkpoint) or a YOLO ONNX export, through a ``forward`` function.

    Attributes:
        augment: run ``augmented`` instead of ``forward`` (Ultralytics' test-time augmentation; off by
            default).
        mask_threshold: probability from which a pixel is inside an instance's mask (segmentation).
    """

    def __init__(
        self,
        forward: Any,
        kind: str,
        count: int,
        size: int,
        points: int,
        threshold: float,
        augmented: Any = None,
    ) -> None:
        """Keep how to run it.

        Args:
            forward: function of the ``(1, 3, size, size)`` input array that gives the raw output (every
                output: a segmentation model's mask prototypes follow its predictions).
            kind: ``classification``, ``detection``, ``keypoints``, ``instance`` or ``obb``.
            count: number of categories.
            size: input side (letterbox, values 0..1, as Ultralytics prepares images).
            points: keypoints per object.
            threshold: lowest score kept.
            augmented: the same as ``forward`` with Ultralytics' test-time augmentation, or None when the
                network has none (see :func:`native_augment`).
        """
        self.forward, self.kind, self.count = forward, kind, count
        self.size, self.points, self.threshold = size, points, threshold
        self.augmented, self.augment = augmented, False
        self.mask_threshold = MASK_THRESHOLD

    @property
    def native_tta(self) -> bool:
        """Whether this network has Ultralytics' own test-time augmentation.

        Returns:
            True when :attr:`augment` can be set.
        """
        return self.augmented is not None

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        width, height = image.size
        policy = "letterbox" if self.kind != "classification" else "center_crop"
        forward = self.augmented if self.augment and self.augmented is not None else self.forward
        raw = forward(to_array(image, self.size, policy, (0, 0, 0), (1, 1, 1)))
        out = _first_tensor(raw)
        if self.kind == "classification":
            values = _numpy(out)[0]
            return {"probabilities": _softmax(values).tolist(), "logits": values.tolist()}
        if self.kind == "instance":
            return self.segments(raw, out, (width, height))
        if self.kind == "obb":
            return self.oriented(out, (width, height))
        boxes, labels, scores, points = yolo_decode(out, self.count, self.points, self.threshold)
        box_array = np.asarray(boxes, dtype="float64").reshape(-1, 4)
        back = options.unfit_boxes(box_array, width, height, self.size, "letterbox").tolist()
        if points is not None:
            points = options.unfit_points(np.asarray(points), width, height, self.size, "letterbox").tolist()
        return {"boxes": back, "labels": labels, "scores": scores, "keypoints": points, "masks": None}

    def segments(self, raw: Any, out: Any, image_size: tuple[int, int]) -> dict[str, Any]:
        """Objects of a YOLO segmentation model: its best ``MAX_MASKED`` candidates with their masks.

        Args:
            raw: the whole output (the prototypes are found in it, :func:`find_protos`).
            out: its predictions ``(1, 4 + C + k, anchors)`` or ``(1, n, 6 + k)``.
            image_size: ``(width, height)`` of the photo.

        Returns:
            See the module docstring (``masks``: :func:`yolo_masks`).
        """
        width, height = image_size
        protos = find_protos(raw, tuple(np.shape(out)), self.count)
        four, labels, scores, coefficients, centred = yolo_rows(
            out, self.count, int(protos.shape[1]), self.threshold
        )
        best = np.argsort(-scores, kind="stable")[:MAX_MASKED]
        boxes = (corners_of(four) if centred else four)[best]
        masks = yolo_masks(coefficients[best], protos, boxes, image_size, self.size, self.mask_threshold)
        back = options.unfit_boxes(boxes.reshape(-1, 4), width, height, self.size, "letterbox").tolist()
        return {
            "boxes": back,
            "labels": (labels[best] + 1).tolist(),
            "scores": scores[best].tolist(),
            "keypoints": None,
            "masks": masks,
        }

    def oriented(self, out: Any, image_size: tuple[int, int]) -> dict[str, Any]:
        """Objects of a YOLO oriented-box (OBB) model: four corners each, and the box around them.

        The angle is the last column of the output (radians); the four box values are the centre, the width
        and the height in both layouts (:func:`yolo_rows`).

        Args:
            out: the predictions ``(1, 4 + C + 1, anchors)`` or ``(1, n, 7)``.
            image_size: ``(width, height)`` of the photo.

        Returns:
            See the module docstring: ``polygons`` holds the corners in photo pixels.
        """
        width, height = image_size
        four, labels, scores, angles, _ = yolo_rows(out, self.count, 1, self.threshold)
        corners = oriented_corners(four, angles[:, 0])
        back = options.unfit_points(corners, width, height, self.size, "letterbox")
        back[..., 0], back[..., 1] = back[..., 0].clip(0, width), back[..., 1].clip(0, height)
        boxes = np.concatenate([back.min(1), back.max(1)], 1) if len(back) else np.zeros((0, 4))
        return {
            "boxes": boxes.tolist(),
            "labels": (labels + 1).tolist(),
            "scores": scores.tolist(),
            "keypoints": None,
            "masks": None,
            "polygons": back.tolist(),
        }


class OnnxEngine:
    """A classifier or semantic segmentation network exported to ONNX with one output."""

    def __init__(self, session: Any, kind: str, settings: dict[str, Any]) -> None:
        """Keep the session and the input settings.

        Args:
            session: the onnxruntime session.
            kind: ``classification`` or ``semantic``.
            settings: ``size``, ``mean``, ``std`` and ``resize``.
        """
        self.session, self.kind, self.settings = session, kind, settings
        self.input = session.get_inputs()[0].name

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        s = self.settings
        array = to_array(image, int(s["size"]), str(s["resize"]), s["mean"], s["std"])
        out = self.session.run(None, {self.input: array})[0]
        if self.kind == "classification":
            values = np.asarray(out).reshape(-1)
            return {"probabilities": _softmax(values).tolist(), "logits": values.tolist()}
        width, height = image.size
        logits = torch.from_numpy(np.asarray(out, dtype="float32"))
        return semantic_of(logits, width, height, int(s["size"]), str(s["resize"]))


class BoxesEngine:
    """A torchvision-style detector exported to ONNX: ``boxes``, ``labels`` (from 1) and ``scores`` outputs.

    Instance models add ``masks`` ``(K, 1, H, W)`` probabilities, keypoint models ``keypoints``
    ``(K, P, 3)``; boxes and points are in pixels of the square input (see ``export_onnx.py``).

    Attributes:
        mask_threshold: probability from which a pixel is inside an instance's mask.
    """

    def __init__(
        self, session: Any, roles: dict[str, int], kind: str, settings: dict[str, Any], threshold: float
    ) -> None:
        """Keep the session, where each output is and the input settings.

        Args:
            session: the onnxruntime session.
            roles: position of each output (``boxes``, ``labels``, ``scores``, ``masks``, ``keypoints``).
            kind: ``detection``, ``instance`` or ``keypoints``.
            settings: ``size``, ``mean``, ``std`` and ``resize``.
            threshold: lowest score kept.
        """
        self.session, self.roles, self.kind, self.settings = session, roles, kind, settings
        first = session.get_inputs()[0]
        self.input, self.batched = first.name, len(first.shape) == 4
        self.threshold, self.mask_threshold = threshold, MASK_THRESHOLD

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        s = self.settings
        width, height = image.size
        size, policy = int(s["size"]), str(s["resize"])
        array = to_array(image, size, policy, s["mean"], s["std"])
        outs = self.session.run(None, {self.input: array if self.batched else array[0]})
        scores = _numpy(outs[self.roles["scores"]]).reshape(-1)
        keep = scores >= self.threshold
        boxes = _numpy(outs[self.roles["boxes"]]).reshape(-1, 4)[keep]
        labels = np.asarray(outs[self.roles["labels"]]).reshape(-1)[keep].astype(int)
        found: dict[str, Any] = {
            "boxes": options.unfit_boxes(boxes, width, height, size, policy).tolist(),
            "labels": labels.tolist(),
            "scores": scores[keep].tolist(),
            "keypoints": None,
            "masks": None,
        }
        if self.kind == "keypoints" and "keypoints" in self.roles:
            points = _numpy(outs[self.roles["keypoints"]])[keep]
            found["keypoints"] = options.unfit_points(points, width, height, size, policy).tolist()
        if self.kind == "instance" and "masks" in self.roles:
            probabilities = torch.from_numpy(_numpy(outs[self.roles["masks"]])[keep].astype("float32"))
            if probabilities.ndim == 4 and tuple(probabilities.shape[-2:]) != (size, size):
                probabilities = torch.nn.functional.interpolate(
                    probabilities, size=(size, size), mode="bilinear", align_corners=False
                )
            step = tiles.mask_step(width, height)
            grid = (-(-width // step), -(-height // step))
            back = options.unfit_map(
                probabilities.reshape(-1, 1, size, size), width, height, size, policy, grid
            )
            found["masks"] = list((back[:, 0] > self.mask_threshold).numpy())
        return found


def box_roles(outputs: list[Any]) -> dict[str, int] | None:
    """Where the outputs of a torchvision-style detector are, by their names or else by their shapes.

    By shape: ``(K, 4)`` boxes, an integer ``(K,)`` for the labels, a float ``(K,)`` for the scores, a 4-D
    output for masks and a 3-D one for keypoints; every output must be one of these.

    Args:
        outputs: the session's outputs (``name``, ``shape`` and ``type`` of each).

    Returns:
        The position of each output found (``boxes``, ``labels`` and ``scores`` at least), or None when the
        outputs are not those of such a detector.
    """
    names = [str(o.name) for o in outputs]
    if {"boxes", "labels", "scores"} <= set(names):
        return {role: names.index(role) for role in BOX_ROLES if role in names}
    roles: dict[str, int] = {}
    for i, output in enumerate(outputs):
        shape, kind = list(output.shape), str(output.type)
        role = (
            "boxes"
            if len(shape) == 2 and shape[-1] == 4
            else "labels"
            if len(shape) == 1 and "int" in kind
            else "scores"
            if len(shape) == 1 and "float" in kind
            else "masks"
            if len(shape) == 4
            else "keypoints"
            if len(shape) == 3
            else ""
        )
        if not role or role in roles:
            return None
        roles[role] = i
    return roles if {"boxes", "labels", "scores"} <= set(roles) else None


def onnx_layout(outputs: list[Any], meta: dict[str, str]) -> str:
    """Which of the layouts ActiveLabel reads an ONNX file has (``ONNX_LAYOUTS``), by its outputs.

    Args:
        outputs: the session's outputs (``name``, ``shape`` and ``type`` of each).
        meta: the file's metadata (an Ultralytics export names its categories in ``names``).

    Returns:
        ``ultralytics``, ``boxes`` (torchvision-style detector), ``logits`` (one ``(N, C)`` output), ``map``
        (one ``(N, C, H, W)`` output) or ``yolo`` (a raw YOLO output ``(1, rows, anchors)``, with the mask
        prototypes ``(1, k, h, w)`` as a second output for segmentation).

    Raises:
        ValueError: another layout (the message lists those that are read).
    """
    if "names" in meta:
        return "ultralytics"
    if box_roles(outputs) is not None:
        return "boxes"
    ranks = [len(o.shape) for o in outputs]
    if ranks == [2]:
        return "logits"
    if ranks == [4]:
        return "map"
    if ranks in ([3], [3, 4]):
        return "yolo"
    raise ValueError(f"{ONNX_UNKNOWN} This file gives {[list(o.shape) for o in outputs]}.")


def metadata_input(meta: dict[str, str]) -> dict[str, Any]:
    """The input settings an ActiveLabel ONNX export records in its metadata (``export_onnx.onnx_metadata``).

    Args:
        meta: the file's metadata (text values).

    Returns:
        ``size``, ``resize``, ``mean`` and ``std`` when the metadata gives them (``mean`` and ``std`` are
        empty there when the network normalises the image itself: left out).
    """
    out: dict[str, Any] = {}
    if meta.get("resize") in options.RESIZE_POLICIES:
        out["resize"] = meta["resize"]
    if str(meta.get("image_size") or "").isdigit():
        out["size"] = int(meta["image_size"])
    for key in ("mean", "std"):
        try:
            values = json.loads(meta.get(key) or "[]")
        except ValueError:
            values = []
        if isinstance(values, list) and len(values) == 3:
            out[key] = [float(v) for v in values]
    return out


def yolo_layout(outputs: list[Any], points: int) -> tuple[str, int | None]:
    """The kind of task and the number of categories of a raw YOLO output, by its shapes.

    Args:
        outputs: the session's outputs: the predictions, and the mask prototypes of a segmentation model.
        points: keypoints per object the person set (0: none).

    Returns:
        ``(kind, categories)``: ``instance`` with prototypes, else ``detection``; the categories are known
        only for the column layout ``(1, 4 + C (+ k), anchors)`` with fixed sizes (else None).
    """
    shape = list(outputs[0].shape)
    masks = int(outputs[1].shape[1]) if len(outputs) > 1 and isinstance(outputs[1].shape[1], int) else 0
    rows, anchors = (shape[-2], shape[-1]) if len(shape) == 3 else (None, None)
    count = None
    if isinstance(rows, int) and isinstance(anchors, int) and rows < anchors:
        count = rows - 4 - masks - points * 3
    return ("instance" if len(outputs) > 1 else "detection"), (count if count and count > 0 else None)


class HfEngine:
    """A Hugging Face ``transformers`` model (classification, detection or semantic segmentation)."""

    def __init__(
        self,
        model: Any,
        processor: Any,
        kind: str,
        settings: dict[str, Any],
        ids: list[int],
        threshold: float,
    ) -> None:
        """Keep the model and how to prepare images.

        Args:
            model: the transformers model, in eval mode.
            processor: its image processor (needed by a detector), or ``None``.
            kind: ``classification``, ``detection`` or ``semantic``.
            settings: ``size``, ``mean``, ``std`` and ``resize`` (classification and semantic segmentation).
            ids: the label ids of the model, in category order.
            threshold: lowest score kept (detection).
        """
        self.model, self.processor, self.kind, self.settings = model, processor, kind, settings
        self.position = {label: i for i, label in enumerate(ids)}
        self.threshold = threshold

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        device = next(self.model.parameters()).device
        width, height = image.size
        if self.kind == "detection":
            inputs = self.processor(images=image, return_tensors="pt").to(device)
            outputs = self.model(**inputs)
            found = self.processor.post_process_object_detection(
                outputs, threshold=self.threshold, target_sizes=[(height, width)]
            )[0]
            labels = [self.position.get(int(i), -1) + 1 for i in found["labels"].tolist()]
            kept = [i for i, label in enumerate(labels) if label > 0]
            return {
                "boxes": [found["boxes"].tolist()[i] for i in kept],
                "labels": [labels[i] for i in kept],
                "scores": [found["scores"].tolist()[i] for i in kept],
                "keypoints": None,
                "masks": None,
            }
        s = self.settings
        array = to_array(image, int(s["size"]), str(s["resize"]), s["mean"], s["std"])
        logits = self.model(pixel_values=torch.from_numpy(array).to(device)).logits
        if self.kind == "classification":
            values = logits[0].cpu().numpy()
            return {"probabilities": _softmax(values).tolist(), "logits": values.tolist()}
        return semantic_of(logits, width, height, int(s["size"]), str(s["resize"]))


def _input_of(own: dict[str, Any], found_size: int | None, fallback: int) -> dict[str, Any]:
    """The input settings to use: the person's, else what the file says, else the fallback side.

    Args:
        own: the ``own`` part of the spec.
        found_size: the input side the file gives, if any.
        fallback: the side when neither gives one.

    Returns:
        ``size``, ``mean``, ``std`` and ``resize``.
    """
    given = dict(own.get("input") or {})
    return {
        "size": int(given.get("size") or found_size or fallback),
        "mean": given.get("mean") or [0.485, 0.456, 0.406],
        "std": given.get("std") or [0.229, 0.224, 0.225],
        "resize": given.get("resize") or "stretch",
    }


def _needs(own: dict[str, Any], kind: str, categories: list[str]) -> list[str]:
    """Settings still missing to run the model.

    Args:
        own: the ``own`` part of the spec.
        kind: the kind of task known now.
        categories: the categories known now.

    Returns:
        ``task_kind`` and/or ``categories`` (and ``model`` for a checkpoint without an architecture).
    """
    out = [] if kind else ["task_kind"]
    if own.get("format") == "checkpoint" and not own.get("worker"):
        out.append("model")
    return out if categories else [*out, "categories"]


def open_checkpoint(own: dict[str, Any]) -> Opened:
    """Read a PyTorch checkpoint and build its network with the training worker of its architecture.

    Args:
        own: the ``own`` part of the spec.

    Returns:
        The opened model (``network``, ``meta``, ``worker``), or what is missing.

    Raises:
        ValueError: the weights do not match the architecture.
    """
    weights, meta = load_weights(Path(own["path"]))
    found: dict[str, Any] = {"outputs": outputs_hint(weights)}
    for key, name in (("model", "model"), ("classes", "categories"), ("task", "task_kind")):
        if meta.get(key):
            found[name] = meta[key]
    points = own.get("num_keypoints") or meta.get("num_keypoints") or keypoints_hint(weights)
    if points:
        found["num_keypoints"] = int(points)
    if meta.get("image_size"):
        found["input"] = {k: meta[k] for k in ("image_size", "mean", "std", "resize") if meta.get(k)}
        found["input"]["size"] = found["input"].pop("image_size")
    kind = str(own.get("task") or found.get("task_kind") or "")
    categories = list(own.get("categories") or found.get("categories") or [])
    opened = Opened(kind, categories, found, _needs(own, kind, categories))
    if opened.needs:
        return opened
    worker = importlib.import_module(own["worker"])
    build = {**own["build"], "classes": categories, "num_keypoints": int(points or 0)}
    built = worker.build_model(build, False)
    network = built[0] if isinstance(built, tuple) else built
    unlike = f"The weights do not match {own['build']['model']} with {len(categories)} categories"
    try:
        result = network.load_state_dict(weights, strict=False)
    except RuntimeError as exc:  # tensors of another shape (another number of categories, another variant)
        first = next((line.strip() for line in str(exc).splitlines() if "size mismatch" in line), "")
        raise ValueError(f"{unlike}: {first[:300]}") from None
    bad = [k for k in result.missing_keys if not k.endswith("num_batches_tracked")]
    unexpected = [k for k in result.unexpected_keys if not k.startswith("aux_classifier.")]
    if bad or unexpected:
        raise ValueError(
            f"{unlike}: {len(bad)} missing and {len(unexpected)} unexpected tensors "
            f"(first: {(bad + unexpected)[0]})."
        )
    settings = _input_of(own, found.get("input", {}).get("size"), int(build["params"]["image_size"]))
    opened.network, opened.worker = network, worker
    opened.meta = {
        "image_size": settings["size"],
        "resize": settings["resize"] if kind in ("classification", "semantic") else "",
        "mean": settings["mean"],
        "std": settings["std"],
    }
    return opened


def yolo_kind(own: dict[str, Any], task_name: str) -> str:
    """The kind of task a YOLO model runs as: the one set for it, which must be the network's.

    Args:
        own: the ``own`` part of the spec (``task``: the kind set, empty when not known yet).
        task_name: the kind of task of the network (``YOLO_TASKS``).

    Returns:
        The kind.

    Raises:
        options.CodedFailure: ``own_model_obb_project`` for an oriented-box (OBB) network set to another kind
            (its boxes are written as polygons: only a segmentation project keeps them).
        ValueError: another kind than the network's.
    """
    kind = str(own.get("task") or task_name)
    if task_name == "obb" and kind != "obb":
        raise options.CodedFailure(
            "This model gives oriented boxes (OBB): they are written as four-point polygons, which only a "
            "segmentation project keeps.",
            "own_model_obb_project",
        )
    if kind != task_name:
        raise ValueError(f"This YOLO model makes {task_name} labels, not {kind} labels.")
    return kind


def open_ultralytics(own: dict[str, Any], device: str, threshold: float) -> Opened:
    """Read an Ultralytics checkpoint (see :func:`load_ultralytics`).

    Args:
        own: the ``own`` part of the spec.
        device: torch device to run on.
        threshold: lowest score kept.

    Returns:
        The opened model (a :class:`YoloEngine`).

    Raises:
        ValueError: a file that is not allowed, a YOLO task that is not supported, or another kind of task
            than the network's (see :func:`yolo_kind`).
        options.CodedFailure: an oriented-box model set to another kind (``own_model_obb_project``).
    """
    data = load_ultralytics(Path(own["path"]))
    network = (data.get("ema") or data["model"]).float().eval().to(device)
    task_name = YOLO_TASKS.get(type(network).__name__) or YOLO_TASKS.get(
        str((data.get("train_args") or {}).get("task"))
    )
    if task_name is None:
        raise ValueError(
            f"Pre-annotation does not support this Ultralytics model ({type(network).__name__})."
        )
    names = getattr(network, "names", None) or {}
    categories = (
        [str(names[k]) for k in sorted(names)] if isinstance(names, dict) else [str(n) for n in names]
    )
    shape = (getattr(network, "yaml", None) or {}).get("kpt_shape") or [0, 3]
    size = (data.get("train_args") or {}).get("imgsz") or (
        224 if task_name == "classification" else YOLO_SIZE
    )
    size = int(max(size) if isinstance(size, list | tuple) else size)
    found: dict[str, Any] = {"task_kind": task_name, "categories": categories, "input": {"size": size}}
    if shape[0]:
        found["num_keypoints"] = int(shape[0])
    kind = yolo_kind(own, task_name)
    chosen = list(own.get("categories") or categories)
    opened = Opened(kind, chosen, found, _needs(own, kind, chosen))
    if not opened.needs:
        opened.engine = YoloEngine(
            lambda array: network(torch.from_numpy(array).to(device)),
            kind,
            len(chosen),
            size,
            int(shape[0]),
            threshold,
            (lambda array: network(torch.from_numpy(array).to(device), augment=True))
            if kind == "detection" and native_augment(network)
            else None,
        )
    return opened


def open_onnx(own: dict[str, Any], device: str, threshold: float) -> Opened:
    """Open an ONNX file by the layout of its outputs (:func:`onnx_layout`).

    An Ultralytics export names its task, categories and input side in its metadata; a raw YOLO output tells
    its kind (detection, or instance segmentation with mask prototypes) and its number of categories by its
    shape; a torchvision-style detector its kind by its outputs. The input settings an ActiveLabel export
    records in its metadata win over the others (:func:`metadata_input`); a torchvision-style detector takes
    values 0..1 unless the metadata gives a normalisation.

    Args:
        own: the ``own`` part of the spec.
        device: ``cpu`` or ``cuda:N`` (CUDA only when onnxruntime has it).
        threshold: lowest score kept.

    Returns:
        The opened model (a :class:`YoloEngine`, an :class:`OnnxEngine` or a :class:`BoxesEngine`).

    Raises:
        ImportError: onnxruntime is missing.
        ValueError: outputs ActiveLabel cannot read, an Ultralytics task it does not run, or another kind of
            task than a YOLO network's.
        options.CodedFailure: an oriented-box model set to another kind (:func:`yolo_kind`), or an ONNX
            file without any input (``own_model_onnx_no_input``).
    """
    if onnxruntime is None:
        raise ImportError("onnxruntime is not installed in the training environment.")
    wanted = [
        p
        for p in PROVIDERS
        if p in onnxruntime.get_available_providers() and (device.startswith("cuda") or p.startswith("CPU"))
    ]
    session = onnxruntime.InferenceSession(str(own["path"]), providers=wanted)
    meta = dict(session.get_modelmeta().custom_metadata_map or {})
    if not session.get_inputs():
        raise options.CodedFailure(
            "This ONNX file has no input to give an image to.", "own_model_onnx_no_input"
        )
    shape = session.get_inputs()[0].shape
    fixed = shape[-1] if len(shape) in (3, 4) and isinstance(shape[-1], int) else None
    outputs = session.get_outputs()
    layout = onnx_layout(outputs, meta)
    found: dict[str, Any] = {"task_kind": ONNX_LAYOUTS[layout], "input": {"size": fixed} if fixed else {}}
    if layout == "ultralytics":  # its task, categories, input side and keypoints
        found.update(ultralytics_metadata(meta, fixed))
    elif layout == "yolo":
        found["task_kind"], count = yolo_layout(outputs, int(own.get("num_keypoints") or 0))
        if count:
            found["outputs"] = count
    elif layout == "boxes":
        roles = box_roles(outputs) or {}
        found["task_kind"] = (
            "instance" if "masks" in roles else "keypoints" if "keypoints" in roles else "detection"
        )
        points = outputs[roles["keypoints"]].shape[1] if "keypoints" in roles else None
        if isinstance(points, int):
            found["num_keypoints"] = points
        found["input"] = {**found["input"], "mean": [0.0] * 3, "std": [1.0] * 3, **metadata_input(meta)}
    else:
        count = outputs[0].shape[1]
        if isinstance(count, int):
            found["outputs"] = count
        found["input"] = {**found["input"], **metadata_input(meta)}
    exported = layout == "ultralytics"
    kind = yolo_kind(own, found["task_kind"]) if exported else str(own.get("task") or found["task_kind"])
    categories = list(own.get("categories") or found.get("categories") or [])
    opened = Opened(kind, categories, found, _needs(own, kind, categories))
    if opened.needs:
        return opened
    if layout in ("ultralytics", "yolo"):
        given = (own.get("input") or {}).get("size")
        size = int(found["input"]["size"] if exported else given or found["input"].get("size") or YOLO_SIZE)
        points = int(found.get("num_keypoints") or own.get("num_keypoints") or 0)
        opened.engine = YoloEngine(
            lambda array: session.run(None, {session.get_inputs()[0].name: array}),
            kind,
            len(categories),
            size,
            points if kind == "keypoints" else 0,
            threshold,
        )
        return opened
    settings = {**_input_of(own, found["input"].get("size"), 224), **found["input"]}
    if layout == "boxes":
        opened.engine = BoxesEngine(session, box_roles(outputs) or {}, kind, settings, threshold)
    else:
        opened.engine = OnnxEngine(session, kind, settings)
    return opened


def ultralytics_metadata(meta: dict[str, str], fixed: int | None) -> dict[str, Any]:
    """What the metadata of an Ultralytics ONNX export tells: task, categories, input side and keypoints.

    Args:
        meta: the file's metadata (``names``, ``task``, ``imgsz``, ``kpt_shape``; Python literals as text).
        fixed: the input side of the graph when it is fixed.

    Returns:
        ``task_kind``, ``categories``, ``input`` (``size``) and, for a pose model, ``num_keypoints``.

    Raises:
        ValueError: a task ActiveLabel does not run.
    """
    names = ast.literal_eval(meta["names"])
    task_kind = YOLO_TASKS.get(str(meta.get("task")), "")
    if not task_kind:
        raise ValueError(f"Pre-annotation does not support this Ultralytics task ({meta.get('task')}).")
    side = ast.literal_eval(meta["imgsz"]) if "imgsz" in meta else fixed
    found: dict[str, Any] = {
        "task_kind": task_kind,
        "categories": [str(names[k]) for k in sorted(names)],
        "input": {"size": int(max(side) if isinstance(side, list | tuple) else side or YOLO_SIZE)},
    }
    points = int((ast.literal_eval(meta["kpt_shape"]) if "kpt_shape" in meta else [0])[0])
    if points:
        found["num_keypoints"] = points
    return found


def open_hf(own: dict[str, Any], device: str, threshold: float) -> Opened:
    """Open a Hugging Face model (a folder, or a Hub id downloaded into the temporary folder).

    Args:
        own: the ``own`` part of the spec.
        device: torch device to run on.
        threshold: lowest score kept (detection).

    Returns:
        The opened model (an :class:`HfEngine`).

    Raises:
        ImportError: transformers is missing.
        ValueError: an architecture ActiveLabel cannot run, or a detector without an image processor.
    """
    if transformers is None:
        raise ImportError("transformers is not installed in the training environment.")
    source = str(own.get("path") or own.get("hub"))
    config = transformers.AutoConfig.from_pretrained(source, trust_remote_code=False)
    architecture = str((getattr(config, "architectures", None) or [""])[0])
    task_name = next((k for suffix, k in HF_TASKS.items() if architecture.endswith(suffix)), "")
    labels = dict(getattr(config, "id2label", None) or {})
    ids = sorted(int(k) for k in labels)
    found: dict[str, Any] = {
        "task_kind": task_name,
        "categories": [str(labels[i]) for i in ids],
        "label": architecture,
    }
    kind = str(own.get("task") or task_name)
    if kind not in HF_AUTO:
        raise ValueError(
            f"Pre-annotation does not support this Hugging Face model ({architecture or 'unknown'})."
        )
    categories = list(own.get("categories") or found["categories"])
    opened = Opened(kind, categories, found, _needs(own, kind, categories))
    if opened.needs:
        return opened
    loader = getattr(transformers, HF_AUTO[kind])
    model = loader.from_pretrained(source, use_safetensors=True, trust_remote_code=False).eval().to(device)
    try:
        processor = transformers.AutoImageProcessor.from_pretrained(source, trust_remote_code=False)
    except (OSError, ValueError):
        processor = None
    if kind == "detection" and processor is None:
        raise ValueError("A Hugging Face detector needs its preprocessor_config.json (image processor).")
    opened.engine = HfEngine(model, processor, kind, _input_of(own, None, 224), ids, threshold)
    return opened


def open_model(own: dict[str, Any], device: str, threshold: float) -> Opened:
    """Read an own model and say what it is (see the module docstring).

    Args:
        own: the ``own`` part of the spec.
        device: torch device (``cpu``, ``cuda:N``, ``mps``).
        threshold: lowest score kept.

    Returns:
        The opened model.

    Raises:
        ValueError: an unknown format, a file that is not allowed or that does not fit its settings.
        ImportError: the package of the format is missing.
    """
    fmt = own.get("format")
    if fmt == "checkpoint":
        return open_checkpoint(own)
    if fmt == "ultralytics":
        return open_ultralytics(own, device, threshold)
    if fmt == "onnx":
        return open_onnx(own, device, threshold)
    if fmt == "hf":
        return open_hf(own, device, threshold)
    raise ValueError(f"Unknown model format '{fmt}'.")
