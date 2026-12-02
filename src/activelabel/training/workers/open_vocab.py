"""Open-vocabulary detectors (#625): OWL-ViT, OWLv2 and Grounding DINO find the objects a text names.

``predict.py`` uses this module for a public model of the catalogue whose ``public`` spec has ``queries``:
the classes of the project, as typed, are the texts the network looks for, so the model needs no training and
no mapping. :func:`open_engine` downloads the checkpoint from the Hugging Face Hub into the run's temporary
folder (``HF_HOME``, removed afterwards) and returns an :class:`OpenVocabEngine`, which answers ``run(image)``
like the engines of ``own_model.py``: ``boxes`` (photo pixels ``[x1, y1, x2, y2]``), ``labels`` (the
position of the class plus one), ``scores``, ``keypoints`` and ``masks`` (both ``None``). A class may
have several texts (queries): ``groups`` gives the class of each query, and the score of a class is the best
of its queries (:func:`class_scores`), so the objects are always labelled with the class, never with the
text. The test-time augmentation and the tiles of ``predict.py`` call ``run`` on the mirror image and on each
tile, like with any other engine.

How each network scores a box:

- OWL-ViT and OWLv2 give one box per image patch and one logit per query: the score of a box is the sigmoid of
  its best query. OWL-ViT stretches the photo to its square input; OWLv2 pads it to a square first (bottom and
  right), so its relative boxes are relative to that square.
- Grounding DINO reads one text, ``"class one. class two."``, and gives one logit per token: the score of a
  class is the highest sigmoid among the tokens of its name. The text is built here from the tokens of each
  name, so the tokens of each class are known exactly; a text longer than the network reads is refused.
- YOLO-World (``yolo_world:<weights>``, Ultralytics, AGPL-3.0 accepted before its install) encodes the
  names once with its CLIP text encoder (``set_classes``) and then is a YOLO detector with one category per
  query: :func:`yolo_world_engine` runs it as the :class:`own_model.YoloEngine` of an Ultralytics checkpoint
  (letterbox to 640, one score per query). Ultralytics' own test-time augmentation does nothing for it, so
  ``predict.py`` flips the photo itself, as for the other open-vocabulary models. Ultralytics downloads the
  weights into the working folder (the run's temporary folder) and the CLIP weights below it.

Standalone like the workers: it runs in the training environment, which has no ActiveLabel.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import torch

try:
    from activelabel.training.workers import own_model
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    import own_model  # type: ignore[no-redef]

# the Hub's downloads go to the run's temporary folder (removed afterwards), and its telemetry is off
os.environ.setdefault("HF_HOME", str(Path(os.environ.get("TMPDIR") or Path.cwd()) / "hf-cache"))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

try:
    import transformers
except ImportError:  # optional: only the transformers models need it (installed with their first run)
    transformers = None
try:  # after own_model, which tells Ultralytics not to install anything
    import ultralytics
except ImportError:  # optional: only YOLO-World needs it (installed once its licence is accepted)
    ultralytics = None

#: The Hugging Face class of each architecture.
CLASSES = {
    "owlvit": "OwlViTForObjectDetection",
    "owlv2": "Owlv2ForObjectDetection",
    "grounding_dino": "GroundingDinoForObjectDetection",
}
YOLO_WORLD = "yolo_world"  # the architecture Ultralytics runs (not transformers)
MAX_CANDIDATES = 300  # most boxes of a photo kept for the selection of predict.py (OWLv2 has 3600 patches)


def split_builder(builder: str) -> tuple[str, str]:
    """The architecture and the Hub checkpoint of a catalogue builder.

    Args:
        builder: ``<architecture>:<checkpoint>``, for example ``owlv2:google/owlv2-base-patch16-ensemble``
            or ``yolo_world:yolov8s-worldv2.pt``.

    Returns:
        ``(architecture, checkpoint)``.

    Raises:
        ValueError: a builder without both parts, or an unknown architecture.
    """
    arch, _, checkpoint = builder.partition(":")
    if (arch not in CLASSES and arch != YOLO_WORLD) or not checkpoint:
        raise ValueError(f"Unknown open-vocabulary model '{builder}'.")
    return arch, checkpoint


def grounding_text(tokenizer: Any, queries: list[str], limit: int) -> tuple[list[int], list[tuple[int, int]]]:
    """The token ids of Grounding DINO's text ``"q1. q2. ..."`` and the tokens of each query.

    Args:
        tokenizer: the BERT tokenizer of the checkpoint.
        queries: the texts to look for.
        limit: most tokens the network reads (its ``max_text_len``).

    Returns:
        ``(ids, spans)``: the ids with ``[CLS]`` and ``[SEP]``, and per query the ``[start, end)``
        positions of its tokens.

    Raises:
        ValueError: the names take more tokens than the network reads.
    """
    dot = tokenizer(".", add_special_tokens=False)["input_ids"]
    ids, spans = [tokenizer.cls_token_id], []
    for query in queries:
        pieces = tokenizer(query, add_special_tokens=False)["input_ids"] or [tokenizer.unk_token_id]
        spans.append((len(ids), len(ids) + len(pieces)))
        ids += [*pieces, *dot]
    ids.append(tokenizer.sep_token_id)
    if len(ids) > limit:
        raise ValueError(
            f"Grounding DINO reads at most {limit} tokens and these {len(queries)} texts of the classes take "
            f"{len(ids)}: pre-annotate fewer classes, or shorter texts, at a time."
        )
    return ids, spans


def class_scores(scores: Any, groups: list[int]) -> Any:
    """The score of each class: the best score among its queries.

    Args:
        scores: ``(..., queries)`` scores.
        groups: the class (position) of each query; every class from 0 has at least one query.

    Returns:
        ``(..., classes)`` tensor.
    """
    count = max(groups) + 1
    return torch.stack(
        [scores[..., [q for q, g in enumerate(groups) if g == c]].amax(-1) for c in range(count)], dim=-1
    )


def yolo_classes(out: Any, groups: list[int]) -> Any:
    """A YOLO-World output with one score column per class instead of one per query.

    Args:
        out: the network's output, ``(1, 4 + queries, anchors)`` (or a tuple that starts with it).
        groups: the class (position) of each query.

    Returns:
        ``(1, 4 + classes, anchors)`` tensor.
    """
    out = out[0] if isinstance(out, (tuple, list)) else out
    merged = class_scores(out[:, 4:, :].transpose(1, 2), groups).transpose(1, 2)
    return torch.cat([out[:, :4, :], merged], dim=1)


def span_scores(probabilities: Any, spans: list[tuple[int, int]]) -> Any:
    """The score of each query: the highest probability among its tokens.

    Args:
        probabilities: ``(boxes, tokens)`` sigmoid of Grounding DINO's logits.
        spans: ``[start, end)`` token positions of each query (:func:`grounding_text`).

    Returns:
        ``(boxes, queries)`` tensor.
    """
    return torch.stack([probabilities[:, start:end].max(-1).values for start, end in spans], dim=-1)


def candidates(
    scores: Any, boxes: Any, size: tuple[int, int], scale: tuple[float, float], floor: float
) -> dict[str, Any]:
    """The boxes of a photo at or above ``floor``, best first, with the query each one found.

    Args:
        scores: ``(boxes, queries)`` probabilities.
        boxes: ``(boxes, 4)`` relative ``[cx, cy, w, h]``.
        size: ``(width, height)`` of the photo.
        scale: pixels of a relative unit along x and y (the photo's sides, or the padded square's).
        floor: lowest score kept.

    Returns:
        ``boxes`` (photo pixels ``[x1, y1, x2, y2]``), ``labels`` (query position plus one), ``scores``, and
        ``keypoints`` and ``masks`` set to ``None``; at most ``MAX_CANDIDATES``.
    """
    best, label = scores.max(-1)
    cx, cy, w, h = boxes.unbind(-1)
    corners = torch.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], dim=-1)
    corners = corners * torch.tensor([scale[0], scale[1], scale[0], scale[1]], dtype=corners.dtype)
    limit = torch.tensor([size[0], size[1], size[0], size[1]], dtype=corners.dtype)
    corners = torch.minimum(corners.clamp(min=0), limit)
    keep = (best >= floor) & (corners[:, 2] > corners[:, 0]) & (corners[:, 3] > corners[:, 1])
    order = best.masked_fill(~keep, -1.0).argsort(descending=True)[:MAX_CANDIDATES]
    order = order[keep[order]]
    return {
        "boxes": corners[order].tolist(),
        "labels": (label[order] + 1).tolist(),
        "scores": best[order].tolist(),
        "keypoints": None,
        "masks": None,
    }


class OpenVocabEngine:
    """An open-vocabulary detector that looks for the same queries in every photo.

    Attributes:
        model: the transformers network, in eval mode.
        processor: its processor (``image_processor`` and ``tokenizer``).
        arch: ``owlvit``, ``owlv2`` or ``grounding_dino``.
        floor: lowest score kept.
        text: the tokenised queries, on the network's device.
        spans: the tokens of each query (Grounding DINO; empty for OWL).
        groups: the class of each query (:func:`class_scores`).
    """

    def __init__(
        self,
        model: Any,
        processor: Any,
        arch: str,
        queries: list[str],
        floor: float,
        groups: list[int] | None = None,
    ) -> None:
        """Tokenise the queries once for the whole run.

        Args:
            model: the transformers network, in eval mode.
            processor: its processor.
            arch: its architecture.
            queries: the texts to look for (the project's classes, or the texts written for them).
            floor: lowest score kept.
            groups: the class (position) of each query; ``None``: one class per query.

        Raises:
            ValueError: no query, or more than Grounding DINO reads (:func:`grounding_text`).
        """
        if not queries:
            raise ValueError("Choose at least one class to look for.")
        self.model, self.processor, self.arch, self.floor = model, processor, arch, floor
        self.groups = list(range(len(queries))) if groups is None else list(groups)
        device = next(model.parameters()).device
        self.spans: list[tuple[int, int]] = []
        if arch == "grounding_dino":
            ids, self.spans = grounding_text(processor.tokenizer, queries, int(model.config.max_text_len))
            tensor = torch.tensor([ids], device=device)
            self.text = {
                "input_ids": tensor,
                "attention_mask": torch.ones_like(tensor),
                "token_type_ids": torch.zeros_like(tensor),
            }
        else:  # OWL: one text per query, at the length of the text encoder (longer names are cut)
            length = int(model.config.text_config.max_position_embeddings)
            tokens = processor.tokenizer(
                queries, padding="max_length", truncation=True, max_length=length, return_tensors="pt"
            )
            self.text = {k: tokens[k].to(device) for k in ("input_ids", "attention_mask")}

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Look for the queries in one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See :func:`candidates`.
        """
        width, height = image.size
        device = self.text["input_ids"].device
        pixels = self.processor.image_processor(images=image, return_tensors="pt").to(device)
        out = self.model(**self.text, **pixels)
        probabilities = out.logits[0].sigmoid().float().cpu()
        boxes = out.pred_boxes[0].float().cpu()
        if self.arch == "grounding_dino":
            probabilities = span_scores(probabilities, self.spans)
        probabilities = class_scores(probabilities, self.groups)
        side = float(max(width, height))
        scale = (side, side) if self.arch == "owlv2" else (float(width), float(height))
        return candidates(probabilities, boxes, (width, height), scale, self.floor)


def yolo_world_engine(
    weights: str, queries: list[str], device: str, floor: float, groups: list[int] | None = None
) -> Any:
    """Open YOLO-World with the queries as its classes (Ultralytics downloads the weights and CLIP's).

    Args:
        weights: Ultralytics weights (``yolov8s-worldv2.pt``) or configuration (``.yaml``, no weights).
        queries: the texts to look for.
        device: torch device to run on.
        floor: lowest score kept.
        groups: the class (position) of each query; ``None``: one class per query.

    Returns:
        An :class:`own_model.YoloEngine` with one category per class (the best of its queries).

    Raises:
        ImportError: ultralytics is not installed in the training environment.
        ValueError: no query.
    """
    if ultralytics is None:
        raise ImportError("ultralytics is not installed in the training environment.")
    if not queries:
        raise ValueError("Choose at least one class to look for.")
    world = ultralytics.YOLOWorld(weights)
    world.set_classes(list(queries))  # encodes the texts once with CLIP
    network = world.model.float().eval().to(device)
    owners = list(range(len(queries))) if groups is None else list(groups)
    return own_model.YoloEngine(
        lambda array: yolo_classes(network(torch.from_numpy(array).to(device)), owners),
        "detection",
        max(owners) + 1,
        own_model.YOLO_SIZE,
        0,
        floor,
    )


def open_engine(
    builder: str, queries: list[str], device: str, floor: float, groups: list[int] | None = None
) -> Any:
    """Download (into the temporary folder) and open an open-vocabulary detector of the catalogue.

    Args:
        builder: ``<architecture>:<checkpoint>`` (:func:`split_builder`).
        queries: the texts to look for.
        device: torch device to run on.
        floor: lowest score kept.
        groups: the class (position) of each query; ``None``: one class per query.

    Returns:
        The engine: an :class:`OpenVocabEngine`, or YOLO-World's (:func:`yolo_world_engine`).

    Raises:
        ImportError: transformers (or ultralytics, for YOLO-World) is not installed in the training
            environment.
        ValueError: an unknown builder, no query, or too many for Grounding DINO.
    """
    arch, checkpoint = split_builder(builder)
    if arch == YOLO_WORLD:
        return yolo_world_engine(checkpoint, queries, device, floor, groups)
    if transformers is None:
        raise ImportError("transformers is not installed in the training environment.")
    model = getattr(transformers, CLASSES[arch]).from_pretrained(checkpoint).eval().to(device)
    processor = transformers.AutoProcessor.from_pretrained(checkpoint)
    return OpenVocabEngine(model, processor, arch, queries, floor, groups)
