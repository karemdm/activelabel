"""Embeddings of texts for the text search and the zero-shot classification of the curation (#624).

Usage: ``python embed_text.py spec.json``. The spec has ``texts`` (the prompts), ``backbone`` (an image-text
model, a key of ``image_text.CHECKPOINTS``: the one that made the similarity map, so that its image
embeddings and these text embeddings share a space), ``device`` (``auto``, ``cpu``, ``cuda:N`` or ``mps``)
and ``output`` (folder that receives ``texts.npy``, one float32 row of length 1 per text, in the order
given). The ``done`` event carries ``{"texts", "dims", "backbone", "scale", "bias"}``: the scale and bias that
turn a cosine into the model's logit.

Prints JSON lines on stdout: ``progress`` (``step``/``steps``: loading, then encoding), then ``done``, or
``error``.

With ``serve`` true in the spec (no ``texts`` nor ``output``) the worker stays warm, as the one of
click-to-segment does (:mod:`activelabel.training.inference.sam_helper`): it loads the model, prints
``{"event": "ready"}``, then reads one JSON request per line of stdin, ``{"id", "op": "encode", "texts"}``,
and answers each with ``{"event": "reply", "id", "vectors", "scale", "bias"}`` (``{"error", "message"}``
for a request it cannot answer); ``stop`` or the end of stdin ends it. A search then costs the encoding of
its text, not the start of Python, PyTorch and the model (#3642).
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any, TextIO

import numpy as np
import torch

try:
    from activelabel.training.workers import common, image_text, options, parent_watch, run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import common  # type: ignore[no-redef]
    import image_text  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]

emit = common.emit  # one definition for every worker; a test replaces ``emit`` on the worker's own module
OP_ENCODE = "encode"
OP_STOP = "stop"


def embed_texts(spec: dict[str, Any]) -> dict[str, Any]:
    """Embed the texts of the spec and write ``texts.npy`` into ``spec["output"]``.

    Args:
        spec: The job spec (see the module docstring).

    Returns:
        Totals ``{"texts", "dims", "backbone", "scale", "bias"}``.

    Raises:
        ValueError: No text to embed, or the backbone is not an image-text model.
    """
    texts = [str(t) for t in spec.get("texts") or []]
    if not texts:
        raise ValueError("No text to embed.")
    name = str(spec.get("backbone") or "")
    image_text.checkpoint(name)  # a clear error before any download
    emit("progress", step=0, steps=2)
    model = image_text.load_model(name)
    emit("progress", step=1, steps=2)
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    vectors, scale, bias = image_text.encode_texts(name, texts, device, model)
    output = Path(spec["output"])
    output.mkdir(parents=True, exist_ok=True)
    np.save(output / "texts.npy", vectors)
    emit("progress", step=2, steps=2)
    return {
        "texts": len(texts),
        "dims": int(vectors.shape[1]),
        "backbone": name,
        "scale": scale,
        "bias": bias,
    }


def answer(name: str, model: Any, device: Any, request: dict[str, Any]) -> dict[str, Any]:
    """The answer of the warm worker to one request.

    Args:
        name: The backbone (a key of ``image_text.CHECKPOINTS``).
        model: The loaded model.
        device: Where it runs.
        request: ``{"op": "encode", "texts": [...]}``.

    Returns:
        ``{"vectors", "scale", "bias"}`` (one list of floats per text, in the order given), or
        ``{"error", "message"}``.
    """
    if request.get("op") != OP_ENCODE:
        return {"error": "unknown_op", "message": str(request.get("op"))}
    texts = [str(t) for t in request.get("texts") or []]
    if not texts:
        return {"error": "no_text", "message": "No text to embed."}
    vectors, scale, bias = image_text.encode_texts(name, texts, device, model)
    return {"vectors": vectors.tolist(), "scale": scale, "bias": bias}


def serve(spec: dict[str, Any], lines: TextIO) -> int:
    """Load the model once, then answer the requests of ``lines`` until ``stop`` or their end.

    Args:
        spec: The job spec (``backbone`` and ``device``).
        lines: The requests, one JSON object per line.

    Returns:
        How many requests were answered.
    """
    name = str(spec.get("backbone") or "")
    image_text.checkpoint(name)  # a clear error before any download
    model = image_text.load_model(name)
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    emit("ready", backbone=name)
    served = 0
    for line in lines:
        if not line.strip():
            continue
        request = json.loads(line)
        if request.get("op") == OP_STOP:
            break
        try:
            reply = answer(name, model, device, request)
        except Exception as exc:  # noqa: BLE001 - the worker goes on with the next request
            reply = {"error": "encode_failed", "message": str(exc) or type(exc).__name__}
        emit("reply", id=request.get("id"), **reply)
        served += 1
    return served


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        if spec.get("serve"):
            serve(spec, sys.stdin)
            return 0
        totals = embed_texts(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        # the code lets the interface say it in its language (a download without internet)
        failure = run_failures.coded(exc, run_failures.MODEL_DOWNLOAD_FAILED)
        emit("error", message=str(exc) or type(exc).__name__, **failure)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=totals)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
