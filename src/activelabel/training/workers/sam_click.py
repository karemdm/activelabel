"""The warm worker of click-to-segment (#1665): SAM 2.1 Tiny or MobileSAM, loaded once, answering on stdin.

Usage: ``python sam_click.py spec.json``. The spec has ``model`` (``sam2.1-tiny`` or ``mobilesam``),
``weights`` (the folder of the SAM 2.1 files or the MobileSAM ``.pt`` file, downloaded and checked by
ActiveLabel before, see :mod:`activelabel.training.inference.sam_click`), ``device`` (``auto``, ``cpu``,
``cuda:N`` or ``mps``) and, in the tests only, ``fake`` (a tiny NumPy network with the same contract).

The worker prints ``{"event": "ready"}`` once the network is loaded, then reads one JSON request per line of
stdin and prints one ``{"event": "reply", "id": ..., ...}`` line per request:

* ``encode`` (``path``, ``out``): the image encoder runs on the image (EXIF rotation applied, as the labels
  are) and its output is written to ``out`` as an ``.npz`` in half precision, through a ``.part`` file
  replaced in one step (a crash never leaves half a file). Answers ``{"bytes", "seconds"}``.
* ``decode`` (``embedding``, ``points`` ``[[x, y, label]]`` relative to the image, label 1 inside and 0
  outside, ``box`` ``[x0, y0, x1, y1]`` relative or null, ``multimask``): the decoder alone, on the cached
  embedding. Answers ``{"masks": [...], "scores": [...], "seconds"}``, each mask the run-length form of
  :func:`predict_labels.encode_mask` subsampled like the other workers (``tiles.mask_step``).
* ``stop`` (or the end of stdin) ends the worker.

A request that fails answers ``{"error": code, "message"}`` (``bad_image``, ``bad_prompt``,
``embedding_unreadable``, ``unknown_op``) and the worker goes on. The network is loaded lazily from
:mod:`sam_adapters`, so this module imports with NumPy and Pillow alone.
"""

from __future__ import annotations

import json
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Any, TextIO

import numpy as np
from PIL import Image, ImageOps

try:
    from activelabel.training.workers import parent_watch, predict_labels, sam_adapters, tiles
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import parent_watch  # type: ignore[no-redef]
    import predict_labels  # type: ignore[no-redef]
    import sam_adapters  # type: ignore[no-redef]
    import tiles  # type: ignore[no-redef]

OP_ENCODE = "encode"
OP_DECODE = "decode"
OP_STOP = "stop"
#: Embeddings kept in memory: the image on screen and the one before, so a click reads no file.
KEPT = 2


def send(event: str, **fields: Any) -> None:
    """Print one event line for ActiveLabel.

    Args:
        event: ``ready``, ``reply`` or ``error``.
        **fields: the other fields of the JSON object.
    """
    print(json.dumps({"event": event, **fields}), flush=True)


def read_rgb(path: str) -> np.ndarray:
    """An image file as an RGB array, turned as it is shown.

    Args:
        path: the image file.

    Returns:
        ``(height, width, 3)`` uint8.
    """
    with Image.open(path) as opened:
        return np.array((ImageOps.exif_transpose(opened) or opened).convert("RGB"))


def write_embedding(target: Path, arrays: dict[str, np.ndarray], height: int, width: int) -> int:
    """Write an embedding file in one step (through ``<name>.part``).

    Args:
        target: the ``.npz`` file.
        arrays: the encoder output, by name.
        height: height of the image in pixels.
        width: width of the image in pixels.

    Returns:
        The size of the file, bytes.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    half = {name: np.asarray(value, dtype=np.float16) for name, value in arrays.items()}
    half["size"] = np.asarray([height, width], dtype=np.int64)
    with part.open("wb") as handle:
        np.savez(handle, **half)  # type: ignore[arg-type]  # numpy stubs read ** as allow_pickle
    os.replace(part, target)
    return target.stat().st_size


def read_embedding(path: Path) -> tuple[dict[str, np.ndarray], tuple[int, int]]:
    """Read an embedding file.

    Args:
        path: the ``.npz`` file of :func:`write_embedding`.

    Returns:
        The arrays in single precision and the ``(height, width)`` of the image.

    Raises:
        ValueError: if the file is not an embedding file.
    """
    with np.load(path) as data:
        if "size" not in data.files:
            raise ValueError("not an embedding file")
        height, width = (int(v) for v in data["size"])
        arrays = {name: data[name].astype(np.float32) for name in data.files if name != "size"}
    return arrays, (height, width)


class Worker:
    """The network, the embeddings in memory and the answers to the requests.

    Args:
        adapter: the network (``sam_adapters``), loaded.
    """

    def __init__(self, adapter: Any) -> None:
        self.adapter = adapter
        self.embeddings: dict[tuple[str, int], tuple[dict[str, np.ndarray], tuple[int, int]]] = {}

    def embedding(self, path: str) -> tuple[dict[str, np.ndarray], tuple[int, int]]:
        """An embedding file, from memory when it was read lately.

        Args:
            path: the file.

        Returns:
            The arrays and the ``(height, width)`` of the image.
        """
        key = (path, os.stat(path).st_mtime_ns)
        found = self.embeddings.pop(key, None) or read_embedding(Path(path))
        self.embeddings[key] = found  # the last one read goes to the end
        while len(self.embeddings) > KEPT:
            self.embeddings.pop(next(iter(self.embeddings)))
        return found

    def encode(self, request: dict[str, Any]) -> dict[str, Any]:
        """Answer an ``encode`` request.

        Args:
            request: ``{path, out}``.

        Returns:
            ``{bytes, seconds}``.
        """
        started = time.perf_counter()
        rgb = read_rgb(str(request["path"]))
        size = write_embedding(Path(str(request["out"])), self.adapter.encode(rgb), *rgb.shape[:2])
        return {"bytes": size, "seconds": round(time.perf_counter() - started, 3)}

    def decode(self, request: dict[str, Any]) -> dict[str, Any]:
        """Answer a ``decode`` request.

        Args:
            request: ``{embedding, points, box, multimask}`` (relative coordinates).

        Returns:
            ``{masks, scores, seconds}``, the masks in the order of the network.

        Raises:
            ValueError: if the prompt has no point and no box.
        """
        started = time.perf_counter()
        arrays, (height, width) = self.embedding(str(request["embedding"]))
        scale = np.asarray([width, height], dtype=np.float32)
        rows = np.asarray(request.get("points") or [], dtype=np.float32).reshape(-1, 3)
        box = request.get("box")
        if not len(rows) and not box:
            raise ValueError("a prompt needs a point or a box")
        pixels = np.asarray(box, dtype=np.float32).reshape(2, 2) * scale if box else None
        masks, scores = self.adapter.decode(
            arrays,
            (height, width),
            rows[:, :2] * scale,
            rows[:, 2].astype(np.int64),
            None if pixels is None else pixels.reshape(4),
            bool(request.get("multimask", True)),
        )
        step = tiles.mask_step(width, height)
        return {
            "masks": [predict_labels.encode_mask(np.asarray(m, dtype=bool)[::step, ::step]) for m in masks],
            "scores": [round(min(max(float(s), 0.0), 1.0), 4) for s in scores],
            "seconds": round(time.perf_counter() - started, 3),
        }

    def answer(self, request: dict[str, Any]) -> dict[str, Any]:
        """Answer one request; a failure is an answer too.

        Args:
            request: one line of stdin.

        Returns:
            The answer of the operation, or ``{error, message}``.
        """
        op = request.get("op")
        try:
            if op == OP_ENCODE:
                return self.encode(request)
            if op == OP_DECODE:
                return self.decode(request)
        except (OSError, Image.DecompressionBombError) as exc:
            code = "bad_image" if op == OP_ENCODE else "embedding_unreadable"
            return {"error": code, "message": str(exc) or type(exc).__name__}
        except (ValueError, KeyError, TypeError) as exc:
            code = "bad_image" if op == OP_ENCODE else "bad_prompt"
            return {"error": code, "message": str(exc) or type(exc).__name__}
        return {"error": "unknown_op", "message": str(op)}


def serve(worker: Worker, lines: TextIO) -> int:
    """Answer the requests of ``lines`` until ``stop`` or their end.

    Args:
        worker: the loaded worker.
        lines: the requests, one JSON object per line.

    Returns:
        How many requests were answered.
    """
    served = 0
    for line in lines:
        if not line.strip():
            continue
        request = json.loads(line)
        if request.get("op") == OP_STOP:
            break
        send("reply", id=request.get("id"), **worker.answer(request))
        served += 1
    return served


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 after ``stop``, 1 after an ``error`` event (the network could not load).
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        adapter = sam_adapters.build(spec)
        adapter.load()
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        send("error", message=str(exc) or type(exc).__name__)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    send("ready", model=spec.get("model"), device=adapter.device)
    serve(Worker(adapter), sys.stdin)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
