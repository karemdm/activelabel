"""Export a saved model to ONNX or TorchScript (run by ActiveLabel in the training environment).

Usage: ``python export_onnx.py spec.json``. The spec has ``checkpoint`` (``best.pt``), ``output``
(``model.onnx`` or ``model.torchscript``), ``format`` (``onnx`` or ``torchscript``; ``onnx`` when absent),
``worker`` (the training worker module that builds the network: ``classification``, ``detection``,
``segmentation`` or ``yolo``), ``task`` (kind of task) and ``build`` (the spec that worker's ``build_model``
reads: ``model``, ``family``, ``classes``, ``params``, ``start`` and, for keypoints, ``num_keypoints``);
``check_image``, optional, is a validation image the exported file is checked on against PyTorch
(``onnx_check``).

The network is rebuilt without its pretrained weights (a ``transformers`` model reads its configuration
from the Hugging Face Hub, as in training) and the saved weights are loaded into it. Inputs and outputs
(ONNX names; a TorchScript module returns the same tensors, in the same order):

- classification: ``images`` (N×3×S×S, normalized with the ``mean`` and ``std`` of the metadata) →
  ``logits`` (N×classes);
- semantic segmentation: ``images`` → ``logits`` (N×(classes+1)×S×S, class 0 is the background);
- regression: ``images`` (as for classification) → ``values`` (N×targets, in the units of the targets: the
  network's normalized outputs times the standard deviation of each target in the training part, plus its
  mean, both recorded in the checkpoint);
- detection, instance segmentation and keypoints (torchvision, and DETR, RT-DETR and Mask2Former of
  ``transformers``): one image ``image`` (3×S×S, RGB values 0..1: the network normalizes it) →
  ``boxes`` (K×4, ``x1, y1, x2, y2`` in pixels of the S×S input), ``labels`` (K, int64, 1 = the first
  class), ``scores`` (K, best first); instance models add ``masks`` (K×1×S×S, probabilities: inside where
  above 0.5); keypoint models add ``keypoints`` (K×P×3: ``x``, ``y``, visibility) and ``keypoints_scores``
  (K×P). K, the number of detections, varies with the image and is 0 when nothing is found; only
  detections scoring at least the training's ``score_thresh`` are returned, at most 100.
- Ultralytics (YOLO) models are exported by Ultralytics itself (``yolo.export_weights``), in its own format.

The photo becomes the S×S input outside the graph, by the resize policy the model was trained with
(``options.py``: stretch, letterbox or center crop). The ONNX file records it in its metadata (``resize``,
``image_size``, ``mean``, ``std``, ``task``, ``outputs``, ``classes`` and ``output_classes``: the class of
each index of the outputs), the TorchScript file in its extra file ``activelabel.json``, and the export
results give it too. An Ultralytics file gets the same keys (ONNX: next to Ultralytics' own; TorchScript: in
``activelabel.json`` next to Ultralytics' ``config.txt``), and a ``description`` without the local paths of
the training. ONNX: opset ``OPSET``, dynamic batch size for
classification, regression and segmentation, a dynamic number of detections for the detectors. TorchScript:
the network traced with ``torch.jit.trace`` on an example input (load it with ``torch.jit.load``).

Prints JSON lines on stdout: ``{"event": "log"|"done"|"error", ...}``.
"""

from __future__ import annotations

import importlib
import json
import os
import re
import sys
import traceback
from pathlib import Path
from typing import Any

import torch

# Ultralytics installs what it misses on its own: here the app installs the packages of an export
os.environ.setdefault("YOLO_AUTOINSTALL", "false")

try:
    from activelabel.training.workers import (
        common,
        fitting,
        onnx_check,
        parent_watch,
        run_failures,
        safe_load,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import common  # type: ignore[no-redef]
    import fitting  # type: ignore[no-redef]
    import onnx_check  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]
    import safe_load  # type: ignore[no-redef]

emit = common.emit  # one definition for every worker; a test replaces ``emit`` on the worker's own module

try:
    import onnx
except ImportError:  # the export installs onnx on demand; report it as an error event
    onnx = None

OPSET = 17
#: Start of the name an exported file has while it is checked (the same text as ``CHECKING_PREFIX`` of
#: ``inference/export.py``, which removes the file of a killed process: this script cannot import it).
CHECKING_PREFIX = ".checking-"
FORMATS = ("onnx", "torchscript")
DETECTION_KINDS = ("detection", "instance", "keypoints")
BACKGROUND = "background"  # the class of index 0 where the outputs have one
ULTRALYTICS_DESCRIPTION = "Ultralytics YOLO model exported by ActiveLabel"
#: An absolute path in a metadata value (a drive letter, or a Unix folder of users or temporaries)
LOCAL_PATH = re.compile(r"(?:^|[\s'\"(=])(?:[A-Za-z]:[\\/]|/(?:home|Users|tmp|var|mnt|private)/)")
#: Output tensors of the exported graph, by kind of task (see the module docstring).
OUTPUTS = {
    "classification": ("logits",),
    "semantic": ("logits",),
    "regression": ("values",),
    "detection": ("boxes", "labels", "scores"),
    "instance": ("boxes", "labels", "scores", "masks"),
    "keypoints": ("boxes", "labels", "scores", "keypoints", "keypoints_scores"),
}
KINDS = tuple(OUTPUTS)
METADATA_FILE = "activelabel.json"  # extra file of a TorchScript export
ULTRALYTICS_CONFIG = "config.txt"  # Ultralytics' own extra file of its TorchScript export (JSON)
EXAMPLE_SEED = 0  # the example image a detector is traced with


def check_keys(missing: list[str], unexpected: list[str]) -> None:
    """Accept only the differences between a pretrained and a plain build of the same network.

    A pretrained torchvision detector uses frozen batch norm (no ``num_batches_tracked``) and a
    pretrained segmentation model has an auxiliary classifier, which inference does not use.

    Args:
        missing: Keys the network has but the checkpoint lacks.
        unexpected: Keys the checkpoint has but the network lacks.

    Raises:
        ValueError: any other missing or unexpected weight.
    """
    bad_missing = [k for k in missing if not k.endswith("num_batches_tracked")]
    bad_unexpected = [k for k in unexpected if not k.startswith("aux_classifier.")]
    if bad_missing or bad_unexpected:
        sample = ", ".join((bad_missing + bad_unexpected)[:5])
        raise run_failures.CodedValueError(
            f"The weights do not match the network ({sample}).", "export_weights_mismatch", sample=sample
        )


class Logits(torch.nn.Module):
    """A segmentation model that returns only its logits (ONNX and TorchScript want plain tensors)."""

    def __init__(self, inner: Any) -> None:
        """Wrap a segmentation model.

        Args:
            inner: The model whose forward returns a dict with an ``out`` entry (the torchvision, smp and
                SegFormer models of the segmentation worker).
        """
        super().__init__()
        self.inner = inner

    def forward(self, x: Any) -> Any:
        """The ``out`` logits of the wrapped model for the images ``x``.

        Args:
            x: Batch of images (N×3×H×W).

        Returns:
            The ``out`` logits tensor.
        """
        return self.inner(x)["out"]


class Values(torch.nn.Module):
    """A regression model that returns its values in the units of the targets, not normalized."""

    def __init__(self, inner: Any, mean: list[float], std: list[float]) -> None:
        """Wrap a regression model.

        Args:
            inner: The network of the regression worker (one normalized output per target).
            mean: The mean of each target in the training part (``target_mean`` of the checkpoint).
            std: Its standard deviation (``target_std``).
        """
        super().__init__()
        self.inner = inner
        self.register_buffer("mean", torch.tensor(mean, dtype=torch.float32))
        self.register_buffer("std", torch.tensor(std, dtype=torch.float32))

    def forward(self, x: Any) -> Any:
        """The values of the targets for the images ``x``.

        Args:
            x: Batch of images (N×3×H×W), normalized as for classification.

        Returns:
            N×targets values, in the units of the targets.
        """
        return self.inner(x).float() * self.std + self.mean


class Detections(torch.nn.Module):
    """A detector that takes one image tensor and returns its detections as a tuple of tensors."""

    def __init__(self, inner: Any, names: tuple[str, ...]) -> None:
        """Wrap a detector of the detection worker.

        Args:
            inner: torchvision detector or ``hf_models.HfDetector``: ``inner([image])`` gives one dict of
                detections per image.
            names: the entries of that dict to return, in order (``OUTPUTS`` of the task).
        """
        super().__init__()
        self.inner = inner
        self.names = names

    def forward(self, image: Any) -> tuple[Any, ...]:
        """The detections of one image.

        Args:
            image: one image, 3×H×W with values 0..1.

        Returns:
            The tensors named by ``names``, in that order.
        """
        found = self.inner([image])[0]
        return tuple(found[name] for name in self.names)


def output_classes(task: str, classes: list[str], family: str = "") -> list[str]:
    """The class of each index of the outputs (a logit, a channel or a label).

    Args:
        task: Kind of task.
        classes: The model's classes, in their order.
        family: The family of the network (``ultralytics`` counts its classes from 0).

    Returns:
        The classes, with ``background`` first where index 0 is the background: the channels of a
        semantic segmentation and the labels of a torchvision or ``transformers`` detector (1 = the first
        class).
    """
    if family != "ultralytics" and (task == "semantic" or task in DETECTION_KINDS):
        return [BACKGROUND, *classes]
    return list(classes)


def onnx_metadata(
    checkpoint: dict[str, Any], size: int, policy: str, task: str = "", classes: list[str] | None = None
) -> dict[str, str]:
    """What a program needs to turn a photo into the graph's input and read its outputs, as metadata.

    Args:
        checkpoint: The saved weights and their meta (``mean`` and ``std`` when the model normalizes).
        size: Side of the square input.
        policy: The resize policy (one of ``fitting.RESIZE_POLICIES``).
        task: Kind of task (adds ``task`` and the output names when given).
        classes: The model's classes (adds ``classes`` and ``output_classes`` when given).

    Returns:
        ``{"resize", "image_size", "mean", "std"}`` (``mean`` and ``std`` as JSON lists: empty when the
        network normalizes the image itself), with ``task`` and ``outputs`` (a JSON list) for a task, and
        ``classes`` and ``output_classes`` (JSON lists, see :func:`output_classes`) for the classes. Text
        values.
    """
    meta = {
        "resize": policy,
        "image_size": str(size),
        "mean": json.dumps(list(checkpoint.get("mean") or ())),
        "std": json.dumps(list(checkpoint.get("std") or ())),
    }
    if task:
        meta.update(task=task, outputs=json.dumps(list(OUTPUTS[task])))
    if classes is not None:
        meta.update(
            classes=json.dumps(list(classes)), output_classes=json.dumps(output_classes(task, list(classes)))
        )
    return meta


def without_local(values: dict[str, Any], local: list[str]) -> dict[str, Any]:
    """The values that name none of the ``local`` folders and no other absolute path (:data:`LOCAL_PATH`).

    Args:
        values: Keys and values of a file's metadata.
        local: Folders that must not appear in the file.

    Returns:
        The values kept.
    """
    marks = [mark.replace("\\", "/").lower() for mark in local if mark]
    return {
        key: value
        for key, value in values.items()
        if not LOCAL_PATH.search(str(value))
        and not any(mark in str(value).replace("\\", "/").lower() for mark in marks)
    }


def clean_ultralytics_onnx(path: Path, metadata: dict[str, str], local: list[str]) -> None:
    """Give an Ultralytics ONNX file ActiveLabel's metadata and drop the local paths it records.

    Ultralytics writes ``description`` as "... trained on <the data file of the training>", a path in a
    temporary folder of the person's computer: it becomes a plain description, and any other value that
    holds one of the ``local`` folders or another absolute path (:data:`LOCAL_PATH`) is removed.

    Args:
        path: The ONNX file, rewritten in place.
        metadata: ActiveLabel's keys and values, added next to Ultralytics' own (Ultralytics' value of a key
            they share stays: Ultralytics reads its ``task`` back when it loads the file).
        local: Folders that must not appear in the file (the training's and the person's home).

    Raises:
        ImportError: ``onnx`` is not installed in the training environment.
    """
    if onnx is None:
        raise run_failures.CodedImportError(
            "onnx is not installed in the training environment.", "train_package_missing", package="onnx"
        )
    graph = onnx.load(str(path))
    kept = without_local({entry.key: entry.value for entry in graph.metadata_props}, local)
    kept = {**metadata, **kept, "description": ULTRALYTICS_DESCRIPTION}
    del graph.metadata_props[:]
    for key, value in kept.items():
        entry = graph.metadata_props.add()
        entry.key, entry.value = key, value
    onnx.save(graph, str(path))


def clean_ultralytics_torchscript(path: Path, metadata: dict[str, str], local: list[str]) -> None:
    """Give an Ultralytics TorchScript file ActiveLabel's ``METADATA_FILE`` and drop its local paths.

    Ultralytics keeps its metadata as JSON in the extra file ``config.txt``: its ``description`` becomes a
    plain one and any value holding a local folder or an absolute path is removed, as for its ONNX file
    (:func:`clean_ultralytics_onnx`).

    Args:
        path: The TorchScript file, rewritten in place.
        metadata: ActiveLabel's keys and values, saved as ``METADATA_FILE`` (JSON).
        local: Folders that must not appear in the file (the training's and the person's home).
    """
    extra = {ULTRALYTICS_CONFIG: ""}
    module = torch.jit.load(str(path), map_location="cpu", _extra_files=extra)
    config = json.loads(extra[ULTRALYTICS_CONFIG] or "{}")
    kept = {**without_local(config, local), "description": ULTRALYTICS_DESCRIPTION}
    files = {ULTRALYTICS_CONFIG: json.dumps(kept), METADATA_FILE: json.dumps(metadata)}
    torch.jit.save(module, str(path), _extra_files=files)


def load_network(spec: dict[str, Any], checkpoint: dict[str, Any]) -> Any:
    """Rebuild the network of the spec and load the saved weights into it.

    Args:
        spec: The job spec (``worker``, ``build``).
        checkpoint: The loaded ``best.pt``.

    Returns:
        The network, in evaluation mode.

    Raises:
        ValueError: the weights do not match the network.
    """
    worker = importlib.import_module(spec["worker"])
    # a transformers detector trained before ``imagenet_input`` was recorded had ImageNet-normalized input
    imagenet = checkpoint.get("imagenet_input", True)
    build = {
        **spec["build"],
        "num_keypoints": checkpoint.get("num_keypoints") or 0,
        "imagenet_input": imagenet,
    }
    built = worker.build_model(build, False)
    model = built[0] if isinstance(built, tuple) else built
    result = model.load_state_dict(checkpoint["state_dict"], strict=False)
    check_keys(list(result.missing_keys), list(result.unexpected_keys))
    return model.eval()


def graph_of(
    model: Any, task: str, size: int, checkpoint: dict[str, Any] | None = None
) -> tuple[Any, Any, dict[str, dict[int, str]]]:
    """The module to export, an example input and the dynamic axes of the ONNX graph.

    Args:
        model: The network of the task, in evaluation mode.
        task: Kind of task (a key of ``OUTPUTS``).
        size: Side of the square input.
        checkpoint: The loaded ``best.pt`` (a regression reads ``target_mean`` and ``target_std`` from it).

    Returns:
        ``(module, example, dynamic_axes)``: a classifier is exported as it is, a segmentation model
        through :class:`Logits`, a regression model through :class:`Values` and a detector through
        :class:`Detections` (one image, traced on a fixed random image).
    """
    names = OUTPUTS[task]
    if task in DETECTION_KINDS:
        generator = torch.Generator().manual_seed(EXAMPLE_SEED)
        example = torch.rand(3, size, size, generator=generator)
        return Detections(model, names).eval(), example, {name: {0: "detections"} for name in names}
    module = model
    if task == "semantic":
        module = Logits(model).eval()
    elif task == "regression":
        saved = checkpoint or {}
        module = Values(model, list(saved["target_mean"]), list(saved["target_std"])).eval()
    axes = {"images": {0: "batch"}, names[0]: {0: "batch"}}
    return module, torch.zeros(1, 3, size, size), axes


def write_onnx(module: Any, example: Any, axes: dict[str, dict[int, str]], task: str, path: Path) -> None:
    """Export ``module`` to an ONNX file (TorchScript-based exporter, opset ``OPSET``).

    Args:
        module: The module to export (see :func:`graph_of`).
        example: Its example input.
        axes: Dynamic axes of the inputs and outputs.
        task: Kind of task (names the input and the outputs).
        path: The file to write.
    """
    with torch.no_grad():
        torch.onnx.export(
            module,
            (example,),
            str(path),
            dynamo=False,
            opset_version=OPSET,
            input_names=list(input_shape(task, 0)),
            output_names=list(OUTPUTS[task]),
            dynamic_axes=axes,
        )


def float_grids(graph: Any) -> int:
    """Make the sampling grids of ``GridSample`` nodes float32 where the exporter left them float64.

    The TorchScript-based exporter types the grid of Mask2Former's deformable attention as float64 next to
    float32 features, a pair ONNX Runtime has no kernel for: a ``Cast`` to float32 is put before such grids
    (the values are those PyTorch samples with, which works in float32).

    Args:
        graph: The ONNX model, changed in place (its types are inferred to find the grids).

    Returns:
        How many grids were cast.
    """
    inferred = onnx.shape_inference.infer_shapes(graph)
    types = {
        v.name: v.type.tensor_type.elem_type for v in [*inferred.graph.value_info, *inferred.graph.input]
    }
    nodes, cast = [], 0
    for node in graph.graph.node:
        if node.op_type == "GridSample" and types.get(node.input[1]) == onnx.TensorProto.DOUBLE:
            cast += 1
            name = f"{node.input[1]}_float"
            nodes.append(
                onnx.helper.make_node(
                    "Cast", [node.input[1]], [name], to=onnx.TensorProto.FLOAT, name=f"FloatGrid{cast}"
                )
            )
            node.input[1] = name
        nodes.append(node)
    del graph.graph.node[:]
    graph.graph.node.extend(nodes)
    return cast


def finish_onnx(path: Path, metadata: dict[str, str]) -> None:
    """Fix the grid types (:func:`float_grids`), write ``metadata`` and check the graph (``onnx.checker``).

    Args:
        path: The ONNX file, rewritten in place.
        metadata: Text keys and values (:func:`onnx_metadata`).

    Raises:
        ImportError: ``onnx`` is not installed in the training environment.
    """
    if onnx is None:
        raise run_failures.CodedImportError(
            "onnx is not installed in the training environment.", "train_package_missing", package="onnx"
        )
    graph = onnx.load(str(path))
    float_grids(graph)
    for key, value in metadata.items():
        entry = graph.metadata_props.add()
        entry.key, entry.value = key, value
    onnx.save(graph, str(path))
    onnx.checker.check_model(str(path))


def write_torchscript(module: Any, example: Any, metadata: dict[str, str], path: Path) -> None:
    """Trace ``module`` on ``example`` and save it as TorchScript, with the metadata as an extra file.

    Args:
        module: The module to export (see :func:`graph_of`).
        example: Its example input.
        metadata: Text keys and values, saved as ``METADATA_FILE`` (JSON) inside the file.
        path: The file to write.
    """
    with torch.no_grad():
        traced = torch.jit.trace(module, (example,), check_trace=False)
    torch.jit.save(traced, str(path), _extra_files={METADATA_FILE: json.dumps(metadata)})


def input_shape(task: str, size: int) -> dict[str, list[str]]:
    """The input of the exported graph, as the export results give it.

    Args:
        task: Kind of task.
        size: Side of the square input.

    Returns:
        ``{"image": ["3", S, S]}`` for a detector, else ``{"images": ["batch", "3", S, S]}``.
    """
    if task in DETECTION_KINDS:
        return {"image": ["3", str(size), str(size)]}
    return {"images": ["batch", "3", str(size), str(size)]}


def checking_name(out: Path) -> Path:
    """The name an exported file has while it is checked: its own suffix, hidden, beside the final file.

    Args:
        out: The final path of the export.

    Returns:
        ``.checking-<name>`` in the same folder.
    """
    return out.with_name(f"{CHECKING_PREFIX}{out.name}")


def export(spec: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the network, load the weights and write the ONNX or TorchScript file.

    Args:
        spec: The job spec (``checkpoint``, ``output``, ``format``, ``worker``, ``task``, ``build``).

    Returns:
        ``{"size", "inputs", "outputs", "opset", "image_size", "resize", "mean", "std"}``: file size in
        bytes, the input shape and output names of the graph, the ONNX opset (``None`` for TorchScript), the
        input image side, the resize policy that makes a photo that input and the normalization (empty
        lists when the network normalizes the image itself); an ONNX file adds ``onnx_check`` and
        ``onnx_ms``, a TorchScript file ``torchscript_check`` and ``torchscript_ms`` (:mod:`onnx_check`: the
        file compared with PyTorch on ``check_image``, and timed). An Ultralytics
        export gives what ``yolo.export_weights`` gives instead of ``inputs`` and ``outputs``, and its file
        the ``onnx_check`` and ``onnx_ms`` (``torchscript_check`` and ``torchscript_ms`` for TorchScript) of
        ``yolo.check_onnx``.

    Raises:
        ValueError: The task or format is not exportable, or the weights do not match the network.
        ImportError: ``onnx`` (or ``ultralytics``) is not installed in the training environment.
    """
    task, fmt = spec["task"], str(spec.get("format") or "onnx")
    if task not in KINDS:
        raise run_failures.CodedValueError(
            f"Export of {task} models is not available yet.", "export_task_unavailable", task=str(task)
        )
    if fmt not in FORMATS:
        raise run_failures.CodedValueError(
            f"Unknown export format '{fmt}'.", "export_format_unknown", format=fmt
        )
    out = Path(spec["output"])
    tmp = out.with_suffix(".part")
    params = spec["build"]["params"]
    if spec["build"].get("family") == "ultralytics":
        size = int(params.get("image_size") or 640)
        policy = str(params.get("resize") or fitting.LEGACY_RESIZE)
        emit(
            "log",
            message=f"exporting {spec['build']['model']} ({task}) to {fmt} with Ultralytics at {size}px",
        )
        worker = importlib.import_module(spec["worker"])
        info = worker.export_weights(Path(spec["checkpoint"]), fmt, size, OPSET, tmp)
        classes = list(spec["build"].get("classes") or [])
        meta = {
            "resize": policy,
            "image_size": str(size),
            "task": task,
            "classes": json.dumps(classes),
            "output_classes": json.dumps(output_classes(task, classes, "ultralytics")),
        }
        local = [str(Path(spec["checkpoint"]).parent.parent), str(Path.home())]
        (clean_ultralytics_onnx if fmt == "onnx" else clean_ultralytics_torchscript)(tmp, meta, local)
        # checked under a name with the real suffix (Ultralytics reads the file by its suffix, which ".part"
        # lacks, #1764) and only then moved to the final name: a check that fails or is stopped never
        # leaves the final file (#4524)
        checking = checking_name(out)
        os.replace(tmp, checking)
        try:
            verified = worker.check_onnx(
                Path(spec["checkpoint"]), checking, task, spec.get("check_image"), size, fmt
            )
            emit("log", message=f"checked against PyTorch: {json.dumps(verified)}")
            os.replace(checking, out)
        finally:
            checking.unlink(missing_ok=True)
        return {"size": out.stat().st_size, "image_size": size, "resize": policy, **info, **verified}
    # never weights_only=False: best.pt may come from an imported package (#1658)
    checkpoint = safe_load.load_checkpoint(spec["checkpoint"])
    model = load_network(spec, checkpoint)
    size = int(checkpoint.get("image_size") or params.get("image_size") or 224)
    policy = str(checkpoint.get("resize") or fitting.LEGACY_RESIZE)
    emit("log", message=f"exporting {spec['build']['model']} ({task}) to {fmt} at {size}px, resize {policy}")
    module, example, axes = graph_of(model, task, size, checkpoint)
    metadata = onnx_metadata(checkpoint, size, policy, task, list(spec["build"].get("classes") or []))
    names = list(OUTPUTS[task])
    if fmt == "onnx":
        write_onnx(module, example, axes, task, tmp)
        finish_onnx(tmp, metadata)
        checked = onnx_check.verify(module, tmp, task, names, spec.get("check_image"), size, checkpoint)
    else:
        write_torchscript(module, example, metadata, tmp)
        checked = onnx_check.verify_torchscript(
            module, tmp, task, names, spec.get("check_image"), size, checkpoint
        )
    emit("log", message=f"checked against PyTorch: {json.dumps(checked)}")
    os.replace(tmp, out)
    return {
        "size": out.stat().st_size,
        "inputs": input_shape(task, size),
        "outputs": list(OUTPUTS[task]),
        "opset": OPSET if fmt == "onnx" else None,
        "image_size": size,
        "resize": policy,
        "mean": list(checkpoint.get("mean") or ()),
        "std": list(checkpoint.get("std") or ()),
        **checked,
    }


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        info = export(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        emit("error", message=str(exc) or type(exc).__name__, **run_failures.coded(exc))
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=info)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
