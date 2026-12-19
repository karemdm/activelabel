"""Export a saved model to ONNX or TorchScript (run by ActiveLabel in the training environment).

Usage: ``python export_onnx.py spec.json``. The spec has ``checkpoint`` (``best.pt``), ``output``
(``model.onnx`` or ``model.torchscript``), ``format`` (``onnx`` or ``torchscript``; ``onnx`` when absent),
``worker`` (the training worker module that builds the network: ``classification``, ``detection``,
``segmentation`` or ``yolo``), ``task`` (kind of task) and ``build`` (the spec that worker's ``build_model``
reads: ``model``, ``family``, ``classes``, ``params``, ``start`` and, for keypoints, ``num_keypoints``);
``check_image``, optional, is a validation image an ONNX file is checked on against PyTorch (``onnx_check``).

The network is rebuilt without its pretrained weights (a ``transformers`` model reads its configuration
from the Hugging Face Hub, as in training) and the saved weights are loaded into it. Inputs and outputs
(ONNX names; a TorchScript module returns the same tensors, in the same order):

- classification: ``images`` (N×3×S×S, normalised with the ``mean`` and ``std`` of the metadata) →
  ``logits`` (N×classes);
- semantic segmentation: ``images`` → ``logits`` (N×(classes+1)×S×S, class 0 is the background);
- detection, instance segmentation and keypoints (torchvision, and DETR, RT-DETR and Mask2Former of
  ``transformers``): one image ``image`` (3×S×S, RGB values 0..1: the network normalises it) →
  ``boxes`` (K×4, ``x1, y1, x2, y2`` in pixels of the S×S input), ``labels`` (K, int64, 1 = the first
  class), ``scores`` (K, best first); instance models add ``masks`` (K×1×S×S, probabilities: inside where
  above 0.5); keypoint models add ``keypoints`` (K×P×3: ``x``, ``y``, visibility) and ``keypoints_scores``
  (K×P). K, the number of detections, varies with the image and is 0 when nothing is found; only
  detections scoring at least the training's ``score_thresh`` are returned, at most 100.
- Ultralytics (YOLO) models are exported by Ultralytics itself (``yolo.export_weights``), in its own format.

The photo becomes the S×S input outside the graph, by the resize policy the model was trained with
(``options.py``: stretch, letterbox or centre crop). The ONNX file records it in its metadata (``resize``,
``image_size``, ``mean``, ``std``, ``task``, ``outputs``), the TorchScript file in its extra file
``activelabel.json``, and the export results give it too. ONNX: opset ``OPSET``, dynamic batch size for
classification and segmentation, a dynamic number of detections for the detectors. TorchScript: the
network traced with ``torch.jit.trace`` on an example input (load it with ``torch.jit.load``).

Prints JSON lines on stdout: ``{"event": "log"|"done"|"error", ...}``.
"""

from __future__ import annotations

import importlib
import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any

import torch

# Ultralytics installs what it misses on its own: here the app installs the packages of an export
os.environ.setdefault("YOLO_AUTOINSTALL", "false")

try:
    from activelabel.training.workers import fitting, onnx_check, safe_load
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import onnx_check  # type: ignore[no-redef]
    import safe_load  # type: ignore[no-redef]

try:
    import onnx
except ImportError:  # the export installs onnx on demand; report it as an error event
    onnx = None

OPSET = 17
FORMATS = ("onnx", "torchscript")
DETECTION_KINDS = ("detection", "instance", "keypoints")
#: Output tensors of the exported graph, by kind of task (see the module docstring).
OUTPUTS = {
    "classification": ("logits",),
    "semantic": ("logits",),
    "detection": ("boxes", "labels", "scores"),
    "instance": ("boxes", "labels", "scores", "masks"),
    "keypoints": ("boxes", "labels", "scores", "keypoints", "keypoints_scores"),
}
KINDS = tuple(OUTPUTS)
METADATA_FILE = "activelabel.json"  # extra file of a TorchScript export
EXAMPLE_SEED = 0  # the example image a detector is traced with


def emit(event: str, **fields: Any) -> None:
    """One JSON line for ActiveLabel.

    Args:
        event: Event name (``log``, ``done`` or ``error``).
        **fields: Extra fields of the JSON object.
    """
    print(json.dumps({"event": event, **fields}), flush=True)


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
        raise ValueError(f"The weights do not match the network ({sample}).")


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


def onnx_metadata(checkpoint: dict[str, Any], size: int, policy: str, task: str = "") -> dict[str, str]:
    """What a program needs to turn a photo into the graph's input, as metadata (text values).

    Args:
        checkpoint: The saved weights and their meta (``mean`` and ``std`` when the model normalises).
        size: Side of the square input.
        policy: The resize policy (one of ``fitting.RESIZE_POLICIES``).
        task: Kind of task (adds ``task`` and the output names when given).

    Returns:
        ``{"resize", "image_size", "mean", "std"}`` (``mean`` and ``std`` as JSON lists: empty when the
        network normalises the image itself), with ``task`` and ``outputs`` (a JSON list) for a task.
    """
    meta = {
        "resize": policy,
        "image_size": str(size),
        "mean": json.dumps(list(checkpoint.get("mean") or ())),
        "std": json.dumps(list(checkpoint.get("std") or ())),
    }
    if task:
        meta.update(task=task, outputs=json.dumps(list(OUTPUTS[task])))
    return meta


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
    build = {**spec["build"], "num_keypoints": checkpoint.get("num_keypoints") or 0}
    built = worker.build_model(build, False)
    model = built[0] if isinstance(built, tuple) else built
    result = model.load_state_dict(checkpoint["state_dict"], strict=False)
    check_keys(list(result.missing_keys), list(result.unexpected_keys))
    return model.eval()


def graph_of(model: Any, task: str, size: int) -> tuple[Any, Any, dict[str, dict[int, str]]]:
    """The module to export, an example input and the dynamic axes of the ONNX graph.

    Args:
        model: The network of the task, in evaluation mode.
        task: Kind of task (a key of ``OUTPUTS``).
        size: Side of the square input.

    Returns:
        ``(module, example, dynamic_axes)``: a classifier is exported as it is, a segmentation model
        through :class:`Logits` and a detector through :class:`Detections` (one image, traced on a fixed
        random image).
    """
    names = OUTPUTS[task]
    if task in DETECTION_KINDS:
        generator = torch.Generator().manual_seed(EXAMPLE_SEED)
        example = torch.rand(3, size, size, generator=generator)
        return Detections(model, names).eval(), example, {name: {0: "detections"} for name in names}
    module = Logits(model).eval() if task == "semantic" else model
    axes = {"images": {0: "batch"}, "logits": {0: "batch"}}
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
        raise ImportError("onnx is not installed in the training environment.")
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


def export(spec: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the network, load the weights and write the ONNX or TorchScript file.

    Args:
        spec: The job spec (``checkpoint``, ``output``, ``format``, ``worker``, ``task``, ``build``).

    Returns:
        ``{"size", "inputs", "outputs", "opset", "image_size", "resize"}``: file size in bytes, the input
        shape and output names of the graph, the ONNX opset (``None`` for TorchScript), the input image side
        and the resize policy that makes a photo that input; an ONNX file adds ``onnx_check`` and
        ``onnx_ms`` (:mod:`onnx_check`: compared with PyTorch on ``check_image``, and timed). An Ultralytics
        export gives what ``yolo.export_weights`` gives instead of ``inputs`` and ``outputs``.

    Raises:
        ValueError: The task or format is not exportable, or the weights do not match the network.
        ImportError: ``onnx`` (or ``ultralytics``) is not installed in the training environment.
    """
    task, fmt = spec["task"], str(spec.get("format") or "onnx")
    if task not in KINDS:
        raise ValueError(f"Export of {task} models is not available yet.")
    if fmt not in FORMATS:
        raise ValueError(f"Unknown export format '{fmt}'.")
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
        os.replace(tmp, out)
        return {"size": out.stat().st_size, "image_size": size, "resize": policy, **info}
    # never weights_only=False: best.pt may come from an imported package (#1658)
    checkpoint = safe_load.load_checkpoint(spec["checkpoint"])
    model = load_network(spec, checkpoint)
    size = int(checkpoint.get("image_size") or params.get("image_size") or 224)
    policy = str(checkpoint.get("resize") or fitting.LEGACY_RESIZE)
    emit("log", message=f"exporting {spec['build']['model']} ({task}) to {fmt} at {size}px, resize {policy}")
    module, example, axes = graph_of(model, task, size)
    metadata = onnx_metadata(checkpoint, size, policy, task)
    checked: dict[str, Any] = {}
    if fmt == "onnx":
        write_onnx(module, example, axes, task, tmp)
        finish_onnx(tmp, metadata)
        names = list(OUTPUTS[task])
        checked = onnx_check.verify(module, tmp, task, names, spec.get("check_image"), size, checkpoint)
        emit("log", message=f"checked against PyTorch: {json.dumps(checked)}")
    else:
        write_torchscript(module, example, metadata, tmp)
    os.replace(tmp, out)
    return {
        "size": out.stat().st_size,
        "inputs": input_shape(task, size),
        "outputs": list(OUTPUTS[task]),
        "opset": OPSET if fmt == "onnx" else None,
        "image_size": size,
        "resize": policy,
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
        emit("error", message=str(exc) or type(exc).__name__)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=info)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    sys.exit(main(sys.argv))
