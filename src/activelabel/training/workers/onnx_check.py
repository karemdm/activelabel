"""Check an exported ONNX or TorchScript file against PyTorch and time it (run by ``export_onnx.py``).

The same input, made from one validation image of the model's dataset version (one with labels first; a
fixed random image when there is none), goes through the PyTorch module that was exported and through
ONNX Runtime on the CPU (or, for a TorchScript file, through the file loaded again, #3179). Each output
is compared in order (logits; boxes, labels, scores, masks and keypoints of the detections, matched by
their order) against a tolerance of its own (``TOLERANCES``); when a detector finds nothing on both
sides, the check says it compared nothing (``passed`` None) instead of passing. The mean time of ``RUNS``
runs is measured too. A difference above the tolerance does not remove the file: the check says so, and
the model card shows a warning.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image

try:
    import onnxruntime
except ImportError:  # installed with the onnx export; reported in the check
    onnxruntime = None

#: Largest absolute difference accepted per output (docs/TRAINING.md, Export): probabilities and logits,
#: then boxes and keypoints in pixels of the input; labels must be equal.
TOLERANCES = {
    "logits": 1e-2,
    "values": 1e-2,
    "scores": 1e-2,
    "masks": 1e-2,
    "keypoints_scores": 1e-2,
    "boxes": 0.1,
    "keypoints": 0.1,
    "labels": 0.0,
}
RUNS = 10
#: The graph takes normalized images; detectors take 0..1.
NORMALISED = ("classification", "regression", "semantic")


def picture(path: str | None, size: int, seed: int = 0) -> np.ndarray:
    """An S×S RGB picture with values 0..1 (3×S×S): the image stretched, or a fixed random one.

    Args:
        path: The validation image (None or unreadable: a random picture).
        size: Side of the square input.
        seed: Seed of the random picture.

    Returns:
        The array, float32.
    """
    if path:
        try:
            with Image.open(path) as img:
                rgb = img.convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
            return np.asarray(rgb, dtype=np.float32).transpose(2, 0, 1) / 255.0
        except (OSError, ValueError):
            pass
    return np.random.default_rng(seed).random((3, size, size), dtype=np.float32)


def model_input(task: str, pixels: np.ndarray, mean: list[float], std: list[float]) -> np.ndarray:
    """The input of the exported graph for a picture.

    Args:
        task: Kind of task.
        pixels: The picture (3×S×S, 0..1).
        mean: Mean per channel of the normalization (empty: the network normalizes itself).
        std: Its standard deviation per channel.

    Returns:
        ``1×3×S×S`` normalized for a classifier, a regression or a segmentation model, else the picture as
        it is.
    """
    if task not in NORMALISED:
        return pixels
    if mean and std:
        pixels = (pixels - np.asarray(mean, np.float32)[:, None, None]) / np.asarray(std, np.float32)[
            :, None, None
        ]
    return pixels[None].astype(np.float32)


def difference(name: str, expected: np.ndarray, got: np.ndarray) -> dict[str, Any]:
    """How far one ONNX output is from PyTorch's.

    Args:
        name: Name of the output (its tolerance).
        expected: PyTorch's output.
        got: ONNX Runtime's output.

    Returns:
        ``{"output", "max_diff", "tolerance", "passed"}``; ``max_diff`` is None when the shapes differ
        (another number of detections), which fails.
    """
    expected, got = np.asarray(expected), np.asarray(got)
    tolerance = TOLERANCES.get(name, 1e-2)
    if expected.shape != got.shape:
        return {"output": name, "max_diff": None, "tolerance": tolerance, "passed": False}
    diff = float(np.abs(expected.astype(np.float64) - got.astype(np.float64)).max()) if expected.size else 0.0
    return {"output": name, "max_diff": diff, "tolerance": tolerance, "passed": diff <= tolerance}


def compare(names: list[str], expected: list[np.ndarray], got: list[np.ndarray]) -> dict[str, Any]:
    """The worst output: a failing one first, else the one closest to its tolerance.

    Args:
        names: Names of the outputs, in order.
        expected: PyTorch's outputs.
        got: ONNX Runtime's outputs.

    Returns:
        ``{"passed", "max_diff", "tolerance", "output"}`` (``passed`` is true when every output passes). When
        every output is empty on both sides (a detector that found nothing on the image), nothing was
        compared: ``{"passed": None, "empty": True, ...}`` (not checked, instead of passed).
    """
    if names and all(
        np.asarray(e).size == 0 and np.asarray(g).size == 0 for e, g in zip(expected, got, strict=True)
    ):
        return {"passed": None, "empty": True, "max_diff": None, "tolerance": None, "output": names[0]}
    found = [difference(n, e, g) for n, e, g in zip(names, expected, got, strict=True)]
    worst = max(found, key=lambda d: (not d["passed"], (d["max_diff"] or 0.0) / max(d["tolerance"], 1e-12)))
    return {**worst, "passed": all(d["passed"] for d in found)}


def torch_outputs(module: Any, data: np.ndarray) -> list[np.ndarray]:
    """The outputs of the PyTorch module for an input.

    Args:
        module: The module that was exported.
        data: Its input.

    Returns:
        Its outputs as arrays, in order.
    """
    with torch.no_grad():
        out = module(torch.from_numpy(data))
    return [o.detach().cpu().numpy() for o in (out if isinstance(out, (tuple, list)) else (out,))]


def timed(session: Any, feeds: dict[str, np.ndarray], runs: int = RUNS) -> tuple[list[Any], float]:
    """Run an ONNX Runtime session once to warm up, then ``runs`` times timed.

    Args:
        session: The inference session.
        feeds: Its input by name.
        runs: How many runs are timed.

    Returns:
        ``(outputs of the last run, mean milliseconds per run)``.
    """
    out = session.run(None, feeds)  # the first run (warm-up) is not timed
    start = time.perf_counter()
    for _ in range(runs):
        out = session.run(None, feeds)
    return out, (time.perf_counter() - start) * 1000.0 / max(runs, 1)


def check(
    module: Any,
    path: Path,
    task: str,
    names: list[str],
    data: np.ndarray,
    runtime: Any = None,
) -> dict[str, Any]:
    """Compare the ONNX file with the module on one input and time it.

    Args:
        module: The PyTorch module that was exported.
        path: The ONNX file.
        task: Kind of task (for the message).
        names: Names of the outputs, in order.
        data: The input.
        runtime: The ``onnxruntime`` module (the installed one when None).

    Returns:
        ``{"onnx_check": {"passed", "max_diff", "tolerance", "output"}, "onnx_ms": mean ms}``.

    Raises:
        ImportError: onnxruntime is not installed.
    """
    runtime = runtime or onnxruntime
    if runtime is None:
        raise ImportError("onnxruntime is not installed in the training environment.")
    session = runtime.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    got, ms = timed(session, {session.get_inputs()[0].name: data})
    found = compare(names, torch_outputs(module, data), [np.asarray(g) for g in got])
    return {"onnx_check": {**found, "task": task}, "onnx_ms": round(ms, 2)}


def safe_check(module: Any, path: Path, task: str, names: list[str], data: np.ndarray) -> dict[str, Any]:
    """:func:`check`, with a failure of the check itself kept as its result (the export stands).

    Args:
        module: The PyTorch module that was exported.
        path: The ONNX file.
        task: Kind of task.
        names: Names of the outputs.
        data: The input.

    Returns:
        What :func:`check` returns, or ``{"onnx_check": {"passed": None, "error": message}}``.
    """
    try:
        return check(module, path, task, names, data)
    except Exception as exc:  # noqa: BLE001 - the file is good; the check could not run
        return {"onnx_check": {"passed": None, "error": str(exc) or type(exc).__name__}}


def verify(
    module: Any,
    path: Path,
    task: str,
    names: list[str],
    image: str | None,
    size: int,
    checkpoint: dict[str, Any],
) -> dict[str, Any]:
    """Check a new ONNX file on the validation image (see the module docstring).

    Args:
        module: The PyTorch module that was exported.
        path: The ONNX file.
        task: Kind of task.
        names: Names of the outputs, in order.
        image: Path of a validation image (None: a fixed random picture).
        size: Side of the square input.
        checkpoint: The saved weights and their meta (``mean`` and ``std``).

    Returns:
        What :func:`safe_check` returns.
    """
    mean, std = list(checkpoint.get("mean") or ()), list(checkpoint.get("std") or ())
    return safe_check(module, path, task, names, model_input(task, picture(image, size), mean, std))


def check_torchscript(
    module: Any, path: Path, task: str, names: list[str], data: np.ndarray
) -> dict[str, Any]:
    """Load the TorchScript file again, compare it with the module on one input and time it (#3179).

    Args:
        module: The PyTorch module that was exported.
        path: The TorchScript file.
        task: Kind of task (for the message).
        names: Names of the outputs, in order.
        data: The input.

    Returns:
        ``{"torchscript_check": {"passed", ...same as the ONNX check}, "torchscript_ms": ms}``.
    """
    loaded = torch.jit.load(str(path), map_location="cpu").eval()
    tensor = torch.from_numpy(data)
    with torch.no_grad():
        out = loaded(tensor)  # the first run (warm-up) is not timed
        start = time.perf_counter()
        for _ in range(RUNS):
            out = loaded(tensor)
    ms = (time.perf_counter() - start) * 1000.0 / RUNS
    got = [o.detach().cpu().numpy() for o in (out if isinstance(out, (tuple, list)) else (out,))]
    found = compare(names, torch_outputs(module, data), got)
    return {"torchscript_check": {**found, "task": task}, "torchscript_ms": round(ms, 2)}


def verify_torchscript(
    module: Any,
    path: Path,
    task: str,
    names: list[str],
    image: str | None,
    size: int,
    checkpoint: dict[str, Any],
) -> dict[str, Any]:
    """Check a new TorchScript file on the validation image, a failure of the check itself kept as its result.

    Args:
        module: The PyTorch module that was exported.
        path: The TorchScript file.
        task: Kind of task.
        names: Names of the outputs, in order.
        image: Path of a validation image (None: a fixed random picture).
        size: Side of the square input.
        checkpoint: The saved weights and their meta (``mean`` and ``std``).

    Returns:
        What :func:`check_torchscript` returns, or ``{"torchscript_check": {"passed": None, "error": ...}}``.
    """
    mean, std = list(checkpoint.get("mean") or ()), list(checkpoint.get("std") or ())
    data = model_input(task, picture(image, size), mean, std)
    try:
        return check_torchscript(module, path, task, names, data)
    except Exception as exc:  # noqa: BLE001 - the file is good; the check could not run
        return {"torchscript_check": {"passed": None, "error": str(exc) or type(exc).__name__}}
