"""Embeddings of the images for the similarity map of the curation (run by ActiveLabel in the training env).

Usage: ``python embed.py spec.json``. The spec has ``items`` (``[{"id", "path"}]``), ``backbone`` (a key of
``BACKBONES``, ``HF_BACKBONES`` or ``image_text.CHECKPOINTS``), ``device`` (``auto``, ``cpu``, ``cuda:N``
or ``mps``), ``output`` (folder that receives ``vectors.npy``, one float32 row per embedded image, and
``ids.json``, the image id of each row) and optionally ``batch_size`` and ``parts``: a folder that gets the
rows already made at least every ``PART_SECONDS`` (``part-*.npz`` with ``ids`` and ``vectors``), so a run cut
short keeps them and the next one embeds only the images left (#3437). torchvision downloads the ImageNet
weights into ``TORCH_HOME`` and ``transformers`` the Hub weights into ``HF_HOME``: the app points both to its
weights cache, so a model is downloaded only once.

The backbone is a small ImageNet network without its classifier, or DINOv2 (Hugging Face, #627): the image is
resized to ``SIZE`` x ``SIZE`` (stretched, as only the content matters here), normalized with the ImageNet
mean and deviation, and the pooled features (for DINOv2 the class token) are the embedding, scaled to length 1
so that distances compare directions. An image-text model (OpenCLIP or SigLIP, #624; see ``image_text``)
prepares the image with its own processor and gives its image embedding, the one its text encoder can be
compared with.

Prints JSON lines on stdout: ``progress`` (``step``/``steps``, after each batch), ``skipped``
(``{"id", "message"}``) for a file that cannot be read, then ``done`` (``{"results": {"images", "dims",
"backbone", "unreadable"}}``), or ``error``.
"""

from __future__ import annotations

import json
import os
import sys
import time
import traceback
import uuid
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torchvision
from PIL import Image
from torchvision.transforms import functional as tf

try:
    from activelabel.training.workers import (
        common,
        hf_models,
        hub_download,
        image_text,
        options,
        parent_watch,
        run_failures,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import common  # type: ignore[no-redef]
    import hf_models  # type: ignore[no-redef]
    import hub_download  # type: ignore[no-redef]
    import image_text  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]

read_image = common.read_image
emit = common.emit  # one definition for every worker; a test replaces ``emit`` on the worker's own module

#: Backbone key -> (torchvision builder, weights enum name). Small networks: they run well on a CPU.
BACKBONES = {
    "mobilenet_v3_small": ("mobilenet_v3_small", "MobileNet_V3_Small_Weights"),
    "resnet18": ("resnet18", "ResNet18_Weights"),
}
#: Backbone key -> Hugging Face checkpoint of a DINOv2 model (Apache-2.0; the class token is the embedding).
HF_BACKBONES = {
    "dinov2_small": "facebook/dinov2-small",
    "dinov2_base": "facebook/dinov2-base",
}
DEFAULT_BACKBONE = "mobilenet_v3_small"
SIZE = 224
BATCH_SIZE = 32
PART_SECONDS = 15.0  # longest time the rows made wait before they are kept in ``parts`` (#3437)
MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)


class ClassToken(torch.nn.Module):
    """A DINOv2 network that answers with its class token (the layer-normalized summary of the image)."""

    def __init__(self, network: Any) -> None:
        """Wrap a ``transformers`` DINOv2 network.

        Args:
            network: A ``Dinov2Model``.
        """
        super().__init__()
        self.network = network

    def forward(self, images: Any) -> Any:
        """The class token of a batch.

        Args:
            images: A float tensor ``N x 3 x SIZE x SIZE``.

        Returns:
            A tensor ``N x hidden size``.
        """
        return self.network(pixel_values=images).pooler_output


def build_backbone(name: str) -> Any:
    """The network ``name``, answering with the features of an image.

    An ImageNet network has its classifier replaced by an identity; a DINOv2 gives its class token; an
    image-text model its image embedding.

    Args:
        name: A key of ``BACKBONES``, ``HF_BACKBONES`` or ``image_text.CHECKPOINTS``.

    Returns:
        The network, with its pretrained weights (downloaded the first time).

    Raises:
        ValueError: ``name`` is not a known backbone, or ``transformers`` is missing for a Hub model.
    """
    if name in image_text.CHECKPOINTS:
        return image_text.ImageFeatures(image_text.load_model(name))
    if name in HF_BACKBONES:
        if hf_models.transformers is None:
            raise run_failures.CodedValueError(
                "DINOv2 needs the 'transformers' package in the training environment.",
                "train_package_missing",
                package="transformers",
            )
        return ClassToken(hf_models.transformers.AutoModel.from_pretrained(HF_BACKBONES[name]))
    if name not in BACKBONES:
        raise run_failures.CodedValueError(f"Unknown backbone '{name}'.", "embed_backbone_unknown", name=name)
    builder, weights = BACKBONES[name]
    model = getattr(torchvision.models, builder)(weights=getattr(torchvision.models, weights).DEFAULT)
    if hasattr(model, "fc"):  # ResNet
        model.fc = torch.nn.Identity()
    else:  # MobileNet: features -> pooling -> classifier
        model.classifier = torch.nn.Identity()
    return model


def to_tensor(image: Any) -> Any:
    """The network input of one RGB image.

    Args:
        image: A PIL image in RGB.

    Returns:
        A float tensor ``3 x SIZE x SIZE``, normalized with the ImageNet mean and deviation.
    """
    resized = image.resize((SIZE, SIZE), Image.Resampling.BILINEAR)
    return tf.normalize(tf.to_tensor(resized), MEAN, STD)


def input_of(name: str) -> Any:
    """How an image becomes the input of a backbone.

    Args:
        name: A backbone key.

    Returns:
        :func:`to_tensor` (a stretched ``SIZE`` square, ImageNet normalization), or for an image-text model
        its own processor (:class:`image_text.Preprocess`).
    """
    return image_text.Preprocess(name) if name in image_text.CHECKPOINTS else to_tensor


def normalise(vectors: Any) -> Any:
    """Rows scaled to length 1 (a zero row stays zero).

    Args:
        vectors: A float array ``N x D``.

    Returns:
        The array with every non-zero row divided by its length.
    """
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms == 0, 1.0, norms)


def save_part(folder: Path, ids: list[str], rows: list[Any]) -> None:
    """Keep rows already made in a part file of their own, written beside and then moved into place.

    Args:
        folder: The ``parts`` folder of the spec.
        ids: Image id of each row.
        rows: The batches of features (not yet scaled to length 1).
    """
    folder.mkdir(parents=True, exist_ok=True)
    name = f"part-{uuid.uuid4().hex}"
    partial_file = folder / f"{name}.tmp"
    with partial_file.open("wb") as out:
        np.savez(out, ids=np.array(ids), vectors=normalise(np.concatenate(rows)).astype(np.float32))
    os.replace(partial_file, folder / f"{name}.npz")


def prepared(prepare: Any, item: dict[str, Any]) -> Any:
    """The network input of one item, or None when its file cannot be used (a ``skipped`` event says why).

    Any error of one image (a missing or corrupt file, a decompression bomb, a format the processor refuses)
    skips that image only: the others go on (#1744).

    Args:
        prepare: How an image becomes the input of the backbone (see :func:`input_of`).
        item: ``{"id", "path"}``.

    Returns:
        The input tensor, or None.
    """
    try:
        return prepare(read_image(item["path"]))
    except Exception as exc:  # noqa: BLE001 - one bad image never stops the map
        emit("skipped", id=item["id"], message=str(exc) or type(exc).__name__)
        return None


def embed(spec: dict[str, Any]) -> dict[str, Any]:
    """Embed every readable item and write ``vectors.npy`` and ``ids.json`` into ``spec["output"]``.

    Args:
        spec: The job spec (see the module docstring).

    Returns:
        Totals ``{"images", "dims", "backbone", "unreadable"}``.

    Raises:
        ValueError: No image could be read (without ``parts``: with them the app counts the earlier rows too).
    """
    name = str(spec.get("backbone") or DEFAULT_BACKBONE)
    model = build_backbone(name)
    prepare = input_of(name)
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    model.to(device).eval()
    items = spec["items"]
    batch_size = int(spec.get("batch_size") or BATCH_SIZE)
    ids: list[str] = []
    rows: list[Any] = []
    batch: list[Any] = []
    batch_ids: list[str] = []
    unreadable = 0
    parts = Path(spec["parts"]) if spec.get("parts") else None
    kept, saved_at = (0, 0), time.monotonic()  # (ids, batches) already in a part file, and its time
    with torch.no_grad():
        for step, item in enumerate(items, start=1):
            tensor = prepared(prepare, item)
            if tensor is None:
                unreadable += 1
            else:
                batch.append(tensor)
                batch_ids.append(str(item["id"]))
            if batch and (len(batch) == batch_size or step == len(items)):
                features = model(torch.stack(batch).to(device))
                rows.append(features.flatten(1).cpu().numpy().astype(np.float32))
                ids.extend(batch_ids)
                batch, batch_ids = [], []
                if parts is not None and time.monotonic() - saved_at >= PART_SECONDS:
                    save_part(parts, ids[kept[0] :], rows[kept[1] :])
                    kept, saved_at = (len(ids), len(rows)), time.monotonic()
                emit("progress", step=step, steps=len(items))  # once per batch, not per image (#1743)
            elif step == len(items):
                emit("progress", step=step, steps=len(items))
    if not ids and parts is None:  # with parts, the rows of an earlier run may be all there is (#3437)
        raise run_failures.CodedValueError("None of the images could be read.", "embed_no_images")
    vectors = normalise(np.concatenate(rows)) if rows else np.zeros((0, 0), dtype=np.float32)
    output = Path(spec["output"])
    output.mkdir(parents=True, exist_ok=True)
    np.save(output / "vectors.npy", vectors)
    (output / "ids.json").write_text(json.dumps(ids), encoding="utf-8")
    return {"images": len(ids), "dims": int(vectors.shape[1]), "backbone": name, "unreadable": unreadable}


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        totals = embed(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        # the code lets the interface say it in its language (a coded error, a download without internet)
        failure = run_failures.coded(exc, run_failures.MODEL_DOWNLOAD_FAILED)
        emit("error", message=str(exc) or type(exc).__name__, **failure)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=totals)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    hub_download.install(torch.hub)  # a cut download of pretrained weights goes on (#3437)
    sys.exit(main(sys.argv))
