"""Embeddings of texts for the text search and the zero-shot classification of the curation (#624).

Usage: ``python embed_text.py spec.json``. The spec has ``texts`` (the prompts), ``backbone`` (an image-text
model, a key of ``image_text.CHECKPOINTS``: the one that made the similarity map, so that its image
embeddings and these text embeddings share a space), ``device`` (``auto``, ``cpu``, ``cuda:N`` or ``mps``)
and ``output`` (folder that receives ``texts.npy``, one float32 row of length 1 per text, in the order
given). The ``done`` event carries ``{"texts", "dims", "backbone", "scale", "bias"}``: the scale and bias that
turn a cosine into the model's logit.

Prints JSON lines on stdout: ``progress`` (``step``/``steps``: loading, then encoding), then ``done``, or
``error``.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers import image_text, options, parent_watch
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import image_text  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]


def emit(event: str, **fields: Any) -> None:
    """One JSON line for ActiveLabel.

    Args:
        event: Event name (``progress``, ``done`` or ``error``).
        **fields: Extra fields of the JSON object.
    """
    print(json.dumps({"event": event, **fields}), flush=True)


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


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        totals = embed_texts(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        emit("error", message=str(exc) or type(exc).__name__)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=totals)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
