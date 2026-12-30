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
  ``ultralytics.nn`` and ``torch.nn`` (and numpy's plain values) are allowed; any other name refuses the file,
  which is then opened with ``weights_only=True`` and those classes allowed (:mod:`safe_load`);
- an ONNX file runs in onnxruntime with its CPU (or CUDA) provider and no custom operator library; when a
  GPU was asked and the installed onnxruntime has no CUDA provider it runs on the CPU and ``found`` says
  ``device_used: cpu``;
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
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import torch

try:
    from activelabel.training.workers import run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import run_failures  # type: ignore[no-redef]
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
try:
    from activelabel.training.workers.safe_load import load_ultralytics
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from safe_load import load_ultralytics  # type: ignore[no-redef]

try:
    from activelabel.training.workers.own_decode import native_augment
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from own_decode import native_augment  # type: ignore[no-redef]

try:
    from activelabel.training.workers.own_engines import (
        ONNX_LAYOUTS,
        BoxesEngine,
        HfEngine,
        OnnxEngine,
        YoloEngine,
        box_roles,
        input_of,
        metadata_input,
        missing_settings,
        onnx_layout,
        yolo_layout,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from own_engines import (  # type: ignore[no-redef]
        ONNX_LAYOUTS,
        BoxesEngine,
        HfEngine,
        OnnxEngine,
        YoloEngine,
        box_roles,
        input_of,
        metadata_input,
        missing_settings,
        onnx_layout,
        yolo_layout,
    )

# Ultralytics must neither install nor download anything here, and the Hub's downloads go to the temporary
# folder
os.environ.setdefault("YOLO_AUTOINSTALL", "false")
os.environ.setdefault("YOLO_OFFLINE", "true")
os.environ.setdefault("HF_HOME", str(Path(os.environ.get("TMPDIR") or Path.cwd()) / "hf-cache"))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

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
            raise run_failures.CodedValueError(
                "No weights (state_dict) were found in this file.", "own_model_no_weights"
            )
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
            raise run_failures.CodedImportError(
                "safetensors is not installed in the training environment.",
                "train_package_missing",
                package="safetensors",
            )
        with safe_open(str(path), framework="pt") as handle:
            meta = dict(handle.metadata() or {})
        return load_safetensors(str(path)), {k: v for k, v in meta.items() if k in META_KEYS}
    try:
        data = torch.load(path, map_location="cpu", weights_only=True)
    except Exception as exc:  # noqa: BLE001 - an unpickling error says the file holds code or objects
        detail = str(exc).splitlines()[0][:300]
        raise run_failures.CodedValueError(
            "This file holds more than weights (Python objects or code), which are not opened. Save the "
            f"state_dict (or use safetensors). Detail: {detail}",
            "own_model_not_plain_weights",
            detail=detail,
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
    opened = Opened(kind, categories, found, missing_settings(own, kind, categories))
    if opened.needs:
        return opened
    worker = importlib.import_module(own["worker"])
    # a checkpoint of ActiveLabel (it records its family) made before ``imagenet_input`` had ImageNet input;
    # any other one is taken as its architecture's processor makes it
    imagenet = meta.get("imagenet_input", True if meta.get("family") else None)
    build = {
        **own["build"],
        "classes": categories,
        "num_keypoints": int(points or 0),
        "imagenet_input": imagenet,
    }
    built = worker.build_model(build, False)
    network = built[0] if isinstance(built, tuple) else built
    unlike = f"The weights do not match {own['build']['model']} with {len(categories)} categories"
    try:
        result = network.load_state_dict(weights, strict=False)
    except RuntimeError as exc:  # tensors of another shape (another number of categories, another variant)
        first = next((line.strip() for line in str(exc).splitlines() if "size mismatch" in line), "")
        raise run_failures.CodedValueError(
            f"{unlike}: {first[:300]}",
            "own_model_weights_mismatch",
            model=own["build"]["model"],
            categories=len(categories),
            detail=first[:300],
        ) from None
    bad = [k for k in result.missing_keys if not k.endswith("num_batches_tracked")]
    unexpected = [k for k in result.unexpected_keys if not k.startswith("aux_classifier.")]
    if bad or unexpected:
        raise run_failures.CodedValueError(
            f"{unlike}: {len(bad)} missing and {len(unexpected)} unexpected tensors "
            f"(first: {(bad + unexpected)[0]}).",
            "own_model_weights_tensors",
            model=own["build"]["model"],
            categories=len(categories),
            missing=len(bad),
            unexpected=len(unexpected),
            first=(bad + unexpected)[0],
        )
    settings = input_of(own, found.get("input", {}).get("size"), int(build["params"]["image_size"]))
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
        run_failures.CodedFailure: ``own_model_obb_project`` for an oriented-box (OBB) network set to another
            kind (its boxes are written as polygons: only a segmentation project keeps them).
        ValueError: another kind than the network's.
    """
    kind = str(own.get("task") or task_name)
    if task_name == "obb" and kind != "obb":
        raise run_failures.CodedFailure(
            "This model gives oriented boxes (OBB): they are written as four-point polygons, which only a "
            "segmentation project keeps.",
            "own_model_obb_project",
        )
    if kind != task_name:
        raise run_failures.CodedValueError(
            f"This YOLO model makes {task_name} labels, not {kind} labels.",
            "own_model_yolo_kind",
            expected=kind,
            found=task_name,
        )
    return kind


def fused(network: Any) -> Any:
    """An Ultralytics network made ready to predict as Ultralytics' own ``predict`` does.

    Its convolutions absorb their batch normalization, and an end-to-end head (YOLO26) drops the one-to-many
    branch that only training reads: the same answers, about a third faster on the CPU.

    Args:
        network: the network, in eval mode.

    Returns:
        The fused network (the same object), or the network as it is when it cannot be fused.
    """
    fuse = getattr(network, "fuse", None)
    return fuse(verbose=False) if callable(fuse) else network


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
        run_failures.CodedFailure: an oriented-box model set to another kind (``own_model_obb_project``).
    """
    data = load_ultralytics(Path(own["path"]))
    network = fused((data.get("ema") or data["model"]).float().eval()).to(device)
    task_name = YOLO_TASKS.get(type(network).__name__) or YOLO_TASKS.get(
        str((data.get("train_args") or {}).get("task"))
    )
    if task_name is None:
        raise run_failures.CodedValueError(
            f"Pre-annotation does not support this Ultralytics model ({type(network).__name__}).",
            "own_model_ultralytics_unsupported",
            model=type(network).__name__,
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
    opened = Opened(kind, chosen, found, missing_settings(own, kind, chosen))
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
            str((own.get("input") or {}).get("resize") or ""),
            max(int(getattr(network, "stride", torch.tensor([32])).max()), 32),  # as Ultralytics' predict
        )
    return opened


def open_onnx(own: dict[str, Any], device: str, threshold: float) -> Opened:
    """Open an ONNX file by the layout of its outputs (:func:`onnx_layout`).

    An Ultralytics export names its task, categories and input side in its metadata; a raw YOLO output tells
    its kind (detection, or instance segmentation with mask prototypes) and its number of categories by its
    shape; a torchvision-style detector its kind by its outputs. The input settings an ActiveLabel export
    records in its metadata win over the others (:func:`metadata_input`); a torchvision-style detector takes
    values 0..1 unless the metadata gives a normalization, and a YOLO network is letterboxed unless the
    metadata names the stretch or center crop it was trained with.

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
        run_failures.CodedFailure: an oriented-box model set to another kind (:func:`yolo_kind`), or an ONNX
            file without any input (``own_model_onnx_no_input``).
    """
    if onnxruntime is None:
        raise run_failures.CodedImportError(
            "onnxruntime is not installed in the training environment.",
            "train_package_missing",
            package="onnxruntime",
        )
    wanted = [
        p
        for p in PROVIDERS
        if p in onnxruntime.get_available_providers() and (device.startswith("cuda") or p.startswith("CPU"))
    ]
    session = onnxruntime.InferenceSession(str(own["path"]), providers=wanted)
    meta = dict(session.get_modelmeta().custom_metadata_map or {})
    if not session.get_inputs():
        raise run_failures.CodedFailure(
            "This ONNX file has no input to give an image to.", "own_model_onnx_no_input"
        )
    shape = session.get_inputs()[0].shape
    fixed = shape[-1] if len(shape) in (3, 4) and isinstance(shape[-1], int) else None
    outputs = session.get_outputs()
    layout = onnx_layout(outputs, meta)
    found: dict[str, Any] = {"task_kind": ONNX_LAYOUTS[layout], "input": {"size": fixed} if fixed else {}}
    if device.startswith("cuda") and "CUDAExecutionProvider" not in session.get_providers():
        found["device_used"] = "cpu"  # the environment's onnxruntime has no CUDA provider (#3500)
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
    opened = Opened(kind, categories, found, missing_settings(own, kind, categories))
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
            resize=str(metadata_input(meta).get("resize") or ""),  # a YOLO model exported here (#2507)
            stride=rectangle_stride(shape, meta),
        )
        return opened
    settings = {**input_of(own, found["input"].get("size"), 224), **found["input"]}
    if layout == "boxes":
        opened.engine = BoxesEngine(session, box_roles(outputs) or {}, kind, settings, threshold)
    else:
        opened.engine = OnnxEngine(session, kind, settings)
    return opened


def rectangle_stride(shape: list[Any], meta: dict[str, str]) -> int:
    """The stride an Ultralytics ONNX export of dynamic size is letterboxed to, as its ``predict`` does.

    Such a graph reads Ultralytics' minimum rectangle (the gray bands cut to a multiple of the stride) rather
    than the whole square; a graph of fixed size, or another YOLO export, gets the square.

    Args:
        shape: the shape of the graph's input (text or None for a dynamic side).
        meta: the file's metadata (an Ultralytics export names its ``stride``).

    Returns:
        The stride, or 0 for the whole square.
    """
    if "names" not in meta or len(shape) != 4 or all(isinstance(side, int) for side in shape[-2:]):
        return 0
    stride = str(meta.get("stride") or "")
    return int(stride) if stride.isdigit() and int(stride) > 0 else 32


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
        raise run_failures.CodedValueError(
            f"Pre-annotation does not support this Ultralytics task ({meta.get('task')}).",
            "own_model_ultralytics_task",
            task=str(meta.get("task")),
        )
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
        raise run_failures.CodedImportError(
            "transformers is not installed in the training environment.",
            "train_package_missing",
            package="transformers",
        )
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
        raise run_failures.CodedValueError(
            f"Pre-annotation does not support this Hugging Face model ({architecture or 'unknown'}).",
            "own_model_hf_unsupported",
            architecture=architecture or "?",
        )
    categories = list(own.get("categories") or found["categories"])
    opened = Opened(kind, categories, found, missing_settings(own, kind, categories))
    if opened.needs:
        return opened
    loader = getattr(transformers, HF_AUTO[kind])
    model = loader.from_pretrained(source, use_safetensors=True, trust_remote_code=False).eval().to(device)
    try:
        processor = transformers.AutoImageProcessor.from_pretrained(source, trust_remote_code=False)
    except (OSError, ValueError):
        processor = None
    if kind == "detection" and processor is None:
        raise run_failures.CodedValueError(
            "A Hugging Face detector needs its preprocessor_config.json (image processor).",
            "own_model_hf_no_processor",
        )
    opened.engine = HfEngine(model, processor, kind, input_of(own, None, 224), ids, threshold)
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
    raise run_failures.CodedValueError(
        f"Unknown model format '{fmt}'.", "own_model_format_unknown", format=str(fmt)
    )
