"""Labels from a saved model for new images (run by ActiveLabel in the training environment).

Usage: ``python predict.py spec.json``. The spec has ``checkpoint`` (``best.pt``), ``worker`` (the
training worker module that builds the network: ``classification`` or ``detection``; a regression network is
built by ``classification``), ``task`` (``classification``, ``detection``, ``keypoints``, ``instance``,
``obb`` (oriented boxes, own models only), ``semantic`` or ``regression``), ``build`` (what that worker's
``build_model`` reads), ``classes`` (in the order of the network's outputs), ``threshold`` (lowest confidence
kept),
``model`` (the saved model's name, e.g. ``m1``), ``items`` (``[{"id", "path"}]``) and ``device`` (``auto``,
``cpu``, ``cuda:N`` or ``mps``; ``auto`` when absent). Optional: ``options`` (the inference parameters of the
run, see ``activelabel/preannotate/run/options.py``: ``nms_iou``, ``max_detections``, ``class_agnostic_nms``,
``min_size``, ``mask_threshold``, ``margin``, ``tta``, ``tile_size``, ``tile_overlap``,
``tile_full_image``; the defaults when absent), ``keep`` (the project
classes to write; the others are treated like categories the project does not use), ``logits`` (true: a
classification ``prediction`` event also carries the raw ``logits``, for the label checks) and
``flip_pairs`` (the left/right keypoint pairs of the project, which a keypoint model's test-time augmentation
needs). For a public pretrained model the spec has ``public`` (``builder``, ``categories``, ``mapping``,
``task``) instead of ``checkpoint``, ``worker`` and ``build``: torchvision downloads the weights, and
categories missing from the mapping are dropped. A public classification network (#728) also has ``build``
(``model``, ``family``, ``image_size``): the classification worker builds it with its ImageNet weights
(torchvision or timm) and every photo is centre-cropped to its input, as ImageNet is evaluated; a public
semantic segmentation network has one too, built by the segmentation worker with torchvision's COCO-VOC
weights, the photo letterboxed to its input. A public Mask R-CNN (instance masks) is a detector here. An
open-vocabulary public model (#625) has ``queries`` (the
texts to look for: the project classes as typed, or the texts written for them) and ``query_classes`` (the
class of each text; older specs: the query itself) in its ``public`` part: ``open_vocab.py`` downloads it from
the Hugging Face Hub and runs it as an engine whose labels are the classes
(the texts of a class are merged back into it).
For a model trained elsewhere (an own model, #728) the spec has ``own`` instead (see ``own_model.py``): the
file is read safely, an ``inspected`` event (``found``, ``needs``) says what it holds, and its ``mapping``
turns its categories into project classes (no ``mapping``: its own category names, for the check run of the
model). An oriented-box (``obb``) own model gives every label ``polygons`` (the four corners of its box,
relative to the image) next to the box around them.

Prints JSON lines on stdout: ``progress`` (``step``/``steps``), one ``prediction`` per image
(``{"id", "labels"}`` in ActiveLabel's label format, coordinates relative to the image; a regression model
gives one label per target with its ``value`` and ``model`` and no ``score``, #712; every other model adds
``signals``, the summary of its confidence that ranks the images to annotate next: see
``activelabel/active_learning/uncertainty.py``, :func:`classification_signals` and :func:`detection_signals`),
then
``done`` (``{"images", "objects"}``), or ``error``. Instance and semantic segmentation models give
every label a ``mask`` (``size`` and run-length ``counts`` of a binary mask of at most
``MAX_MASK_SIDE`` pixels on its longer side, relative to the whole image): this process has no
OpenCV, ActiveLabel turns the masks into polygons. Preprocessing is the one used to evaluate the
model in training: the resize policy saved with the weights (``options.py``) brings the photo to the model's
input size, with ImageNet normalisation for classification and segmentation and values 0..1 for detection;
boxes, keypoints and masks are taken back to the photo with the same policy. A model saved before the policy
existed is read as it was trained: stretched (classification, segmentation), or the photo as it is
(detection, which resized inside the network), like a public model.

With the ``tta`` option (test-time augmentation, #325) every photo is also run flipped left to right and the
two answers are merged (``tta.py``: probabilities and logits averaged, boxes fused, keypoints swapped with
``flip_pairs``); the ``signals`` then summarise the merged answer. A detection checkpoint of Ultralytics
uses Ultralytics' own augmentation instead (``augment=True``, flips and scales). A regression model has no
test-time augmentation.

With ``tile_size`` (tiles, #331; 0 or absent: off) a detection or instance segmentation model runs on
overlapping tiles of that many pixels (``tile_overlap``) instead of the whole photo, and also on the whole
photo when ``tile_full_image`` is true (a photo that fits in one tile is run once); the boxes are taken back
to the photo and merged (``tiles.py``: class-aware, a piece of an object cut by a tile edge joins the whole
box). With test-time augmentation each tile is also flipped. Other kinds of model refuse tiles.
"""

from __future__ import annotations

import importlib
import json
import math
import os
import sys
import traceback
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torchvision
from PIL import Image, ImageOps
from torchvision.transforms.functional import pil_to_tensor

try:
    from activelabel.training.workers import open_vocab, options, own_model, tiles, tta
    from activelabel.training.workers.scores import DETECTION_KINDS
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import open_vocab  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import own_model  # type: ignore[no-redef]
    import tiles  # type: ignore[no-redef]
    import tta  # type: ignore[no-redef]
    from scores import DETECTION_KINDS  # type: ignore[no-redef]

try:
    from activelabel.training.workers import own_decode
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import own_decode  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting, run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]

KINDS = ("classification", "detection", "keypoints", "instance", "obb", "semantic", "regression")
MAX_MASK_SIDE = tiles.MAX_MASK_SIDE
#: Subsampling step that brings the longer side of a mask to at most ``MAX_MASK_SIDE`` (``tiles.mask_step``).
mask_step = tiles.mask_step
MASK_THRESHOLD = 0.5  # instance mask probability that counts as inside the object
SIGNAL_FLOOR = (
    0.5  # the confidence summary keeps candidate objects down to this share of the minimum confidence
)
SIGNAL_DIGITS = 4
TILE_OVERLAP = 0.2  # overlap of the tiles when the run does not say (the option's default)


def emit(event: str, **fields: Any) -> None:
    """One JSON line for ActiveLabel.

    Args:
        event: Event name (``progress``, ``prediction``, ``skipped``, ``done`` or ``error``).
        **fields: Extra fields of the JSON object.
    """
    print(json.dumps({"event": event, **fields}), flush=True)


def _clamp(value: float) -> float:
    """``value`` limited to the range 0..1.

    Args:
        value: Any number.

    Returns:
        The number clamped to 0..1.
    """
    return min(1.0, max(0.0, value))


def classification_labels(
    probabilities: list[float], classes: list[str], threshold: float, model: str, margin: float = 0.0
) -> list[dict[str, Any]]:
    """The most likely class when it reaches ``threshold`` and beats the next by ``margin`` (else no label).

    The image stays without a label when the model is unsure, and also when its most likely class was not
    chosen (an empty name): the second most likely class is never written in its place.

    Args:
        probabilities: Probability of each class, in the order of ``classes``.
        classes: Class names, in the order of the network's outputs (``""``: a class not to write).
        threshold: Lowest confidence kept.
        model: Name of the saved model, stored in the label.
        margin: Lowest difference between the two most likely classes.

    Returns:
        A list with one label (``label``, ``score``, ``model``), or an empty list.
    """
    best = max(range(len(probabilities)), key=lambda i: probabilities[i])
    score = float(probabilities[best])
    second = max((float(p) for i, p in enumerate(probabilities) if i != best), default=0.0)
    if score < threshold or score - second < margin or best >= len(classes) or not classes[best]:
        return []
    return [{"label": classes[best], "score": round(score, 4), "model": model}]


def classification_signals(probabilities: list[float]) -> dict[str, float]:
    """The confidence summary of a classification: the two highest probabilities and the normalised entropy.

    Args:
        probabilities: Probability of each class of the network (they add up to 1).

    Returns:
        ``{"p1", "p2", "entropy"}``: ``entropy`` is divided by its largest possible value (``log`` of the
        number of classes), so it goes from 0 (one class is certain) to 1 (every class as likely).
    """
    ordered = sorted((float(p) for p in probabilities), reverse=True)
    p1 = ordered[0] if ordered else 0.0
    p2 = ordered[1] if len(ordered) > 1 else 0.0
    entropy = -sum(p * math.log(p) for p in ordered if p > 0)
    spread = entropy / math.log(len(ordered)) if len(ordered) > 1 else 0.0
    return {
        "p1": round(_clamp(p1), SIGNAL_DIGITS),
        "p2": round(_clamp(p2), SIGNAL_DIGITS),
        "entropy": round(_clamp(spread), SIGNAL_DIGITS),
    }


def detection_signals(
    boxes: list[list[float]],
    labels: list[int],
    scores: list[float],
    width: int,
    height: int,
    classes: list[str | None],
    threshold: float,
    opts: dict[str, Any] | None = None,
) -> dict[str, list[float]]:
    """The confidence summary of a detection: the confidence of the candidate objects, weaker ones included.

    The candidates are chosen like the labels (:func:`select_detections`: chosen classes, smallest size, NMS,
    the most per image) but down to ``SIGNAL_FLOOR`` times the minimum confidence, so the summary also sees
    the objects the model hesitated about.

    Args:
        boxes: Boxes ``[x1, y1, x2, y2]`` in pixels.
        labels: Class index of each box (0 is background).
        scores: Confidence of each box.
        width: Image width in pixels.
        height: Image height in pixels.
        classes: Project class names (index 0 of the list is class 1); ``None`` marks a class not to write.
        threshold: Minimum confidence of the run.
        opts: The inference parameters of the run (see :func:`select_detections`).

    Returns:
        ``{"scores": [...]}``, the highest first.
    """
    picked = select_detections(boxes, labels, scores, width, height, classes, threshold * SIGNAL_FLOOR, opts)
    return {"scores": [round(float(scores[i]), SIGNAL_DIGITS) for i in picked]}


def regression_labels(
    outputs: list[float], targets: list[str], means: list[float], stds: list[float], model: str
) -> list[dict[str, Any]]:
    """The value of each target from the outputs of a regression network (#712).

    The network was trained on targets normalised with the mean and standard deviation of the training part
    (kept in its checkpoint): the value is ``output * std + mean``. A regression value has no confidence, so
    the label has no ``score``; the ``model`` tells it is a prediction waiting for review.

    Args:
        outputs: One output per target, in the order of ``targets``.
        targets: Target names, in the order of the network's outputs (``""``: a target not to write).
        means: Mean of each target in the training part.
        stds: Standard deviation of each target in the training part.
        model: Name of the saved model, stored in the label.

    Returns:
        One label (``label``, ``value``, ``model``) per target written; a value that is not a finite number
        is left out.
    """
    labels = []
    for output, target, mean, std in zip(outputs, targets, means, stds, strict=True):
        value = float(output) * float(std) + float(mean)
        if target and math.isfinite(value):
            labels.append({"label": target, "value": value, "model": model})
    return labels


def encode_mask(mask: Any) -> dict[str, Any]:
    """Run-length form of a 2-D boolean array: ``{"size": [h, w], "counts": [...]}``.

    ``counts`` are the lengths of the alternating runs of the flattened (row by row) mask, the first
    one of zeros (possibly 0 long).

    Args:
        mask: 2-D boolean array (anything ``numpy`` converts to one; needs a ``shape``).

    Returns:
        ``{"size": [h, w], "counts": [...]}``.
    """
    flat = np.asarray(mask, dtype=bool).reshape(-1)
    changes = np.flatnonzero(flat[1:] != flat[:-1]) + 1
    bounds = np.concatenate(([0], changes, [len(flat)]))
    counts = np.diff(bounds).tolist()
    if len(flat) and flat[0]:
        counts.insert(0, 0)
    return {"size": [int(mask.shape[0]), int(mask.shape[1])], "counts": counts}


def semantic_labels(
    classes_map: Any, confidence: Any, classes: list[str | None], threshold: float, model: str
) -> list[dict[str, Any]]:
    """One label per class found in a per-pixel class map (0 is background, then the project's classes).

    The score of a class is the mean confidence of its pixels; classes below ``threshold`` are left
    out. The label has only a mask: ActiveLabel splits it into one polygon object per region.

    Args:
        classes_map: 2-D array with the class index of each pixel.
        confidence: 2-D array, same shape, with the confidence of each pixel.
        classes: Project class names (index 0 of the list is class 1 of the map); ``None`` marks a
            category the project does not use.
        threshold: Lowest mean confidence kept.
        model: Name of the saved model, stored in each label.

    Returns:
        A list of labels (``label``, ``score``, ``model``, ``mask``).
    """
    out = []
    for index in np.unique(classes_map):
        if index < 1 or index > len(classes) or classes[int(index) - 1] is None:
            continue
        inside = classes_map == index
        score = float(confidence[inside].mean())
        if score >= threshold:
            out.append(
                {
                    "label": classes[int(index) - 1],
                    "score": round(score, 4),
                    "model": model,
                    "mask": encode_mask(inside),
                }
            )
    return out


def detection_labels(
    boxes: list[list[float]],
    labels: list[int],
    scores: list[float],
    width: int,
    height: int,
    classes: list[str | None],
    threshold: float,
    model: str,
    keypoints: list[list[list[float]]] | None = None,
    masks: list[Any] | None = None,
    polygons: list[list[list[float]]] | None = None,
) -> list[dict[str, Any]]:
    """Objects at or above ``threshold``: relative box ``[x, y, w, h]``, class name (0 is background).

    Args:
        boxes: Boxes ``[x1, y1, x2, y2]`` in pixels.
        labels: Class index of each box (0 is background).
        scores: Confidence of each box.
        width: Image width in pixels.
        height: Image height in pixels.
        classes: Project class names (index 0 of the list is class 1); ``None`` marks a category the
            project does not use.
        threshold: Lowest confidence kept.
        model: Name of the saved model, stored in each label.
        keypoints: Per detection, a list of ``[x, y, visibility]`` points in pixels (optional).
        masks: One boolean 2-D array per detection, any resolution; adds a ``mask`` to each object
            (optional).
        polygons: Per detection, the ``[x, y]`` corners of its oriented box in pixels; adds them as the
            object's one ring of ``polygons`` (optional).

    Returns:
        A list of labels with ``label``, ``bbox``, ``score``, ``model`` and, when given, ``keypoints``,
        ``mask`` and ``polygons``.
    """
    out = []
    for i, (box, label, score) in enumerate(zip(boxes, labels, scores, strict=True)):
        if score < threshold or not 1 <= int(label) <= len(classes) or classes[int(label) - 1] is None:
            continue  # below the threshold, background, or a category the project does not use
        x1, y1, x2, y2 = (float(v) for v in box)
        x, y = _clamp(x1 / width), _clamp(y1 / height)
        w, h = _clamp(x2 / width) - x, _clamp(y2 / height) - y
        if w <= 0 or h <= 0:
            continue
        item: dict[str, Any] = {
            "label": classes[int(label) - 1],
            "bbox": [round(x, 6), round(y, 6), round(w, 6), round(h, 6)],
            "score": round(float(score), 4),
            "model": model,
        }
        if keypoints is not None:
            item["keypoints"] = [
                [
                    round(_clamp(p[0] / width), 6),
                    round(_clamp(p[1] / height), 6),
                    2 if (p[2] if len(p) > 2 else 1) > 0 else 0,
                ]
                for p in keypoints[i]
            ]
        if masks is not None:
            item["mask"] = encode_mask(masks[i])
        if polygons is not None:
            item["polygons"] = [
                [[round(_clamp(p[0] / width), 6), round(_clamp(p[1] / height), 6)] for p in polygons[i]]
            ]
        out.append(item)
    return out


def _iou(box: Any, others: Any) -> Any:
    """Intersection over union of one box with several.

    Args:
        box: ``[x1, y1, x2, y2]``.
        others: ``(N, 4)`` array of boxes.

    Returns:
        ``(N,)`` array of IoU values.
    """
    x1 = np.maximum(box[0], others[:, 0])
    y1 = np.maximum(box[1], others[:, 1])
    x2 = np.minimum(box[2], others[:, 2])
    y2 = np.minimum(box[3], others[:, 3])
    inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
    area = (box[2] - box[0]) * (box[3] - box[1])
    areas = (others[:, 2] - others[:, 0]) * (others[:, 3] - others[:, 1])
    return inter / np.maximum(area + areas - inter, 1e-9)


def select_detections(
    boxes: list[list[float]],
    labels: list[int],
    scores: list[float],
    width: int,
    height: int,
    classes: list[str | None],
    threshold: float,
    opts: dict[str, Any] | None = None,
) -> list[int]:
    """Which detections to keep: confidence, chosen class, smallest size, NMS and the most per image.

    Args:
        boxes: Boxes ``[x1, y1, x2, y2]`` in pixels.
        labels: Class index of each box (0 is background).
        scores: Confidence of each box.
        width: Image width in pixels.
        height: Image height in pixels.
        classes: Project class names (index 0 of the list is class 1); ``None`` marks a class not to write.
        threshold: Lowest confidence kept.
        opts: ``nms_iou`` (boxes overlapping more than this become one), ``class_agnostic_nms`` (also across
            classes), ``min_size`` (shorter side, as a share of the image's) and ``max_detections``.

    Returns:
        Indices of the kept detections, highest confidence first.
    """
    opts = opts or {}
    iou = float(opts.get("nms_iou", 1.0))
    agnostic = bool(opts.get("class_agnostic_nms", False))
    min_size = float(opts.get("min_size", 0.0))
    most = int(opts.get("max_detections", len(scores) or 1))
    candidates = []
    for i, (box, label, score) in enumerate(zip(boxes, labels, scores, strict=True)):
        if score < threshold or not 1 <= int(label) <= len(classes) or classes[int(label) - 1] is None:
            continue
        if min((box[2] - box[0]) / width, (box[3] - box[1]) / height) < min_size:
            continue
        candidates.append(i)
    candidates.sort(key=lambda i: -scores[i])
    array = np.asarray(boxes, dtype="float64").reshape(-1, 4)
    kept: list[int] = []
    for i in candidates:
        if len(kept) >= most:
            break
        rivals = [k for k in kept if agnostic or labels[k] == labels[i]]
        if rivals and iou < 1.0 and float(_iou(array[i], array[rivals]).max()) > iou:
            continue
        kept.append(i)
    return kept


def tune_detector(model: Any, threshold: float, opts: dict[str, Any] | None = None) -> None:
    """Set the confidence, NMS IoU and objects per image inside a torchvision detector.

    The detector keeps candidates down to ``threshold`` (its default is 0.05) and applies the per-class NMS
    with ``nms_iou``; it may keep more objects than ``max_detections`` (at least its own default), because
    :func:`select_detections` cuts after the NMS across classes.

    Args:
        model: The torchvision detection network.
        threshold: Lowest confidence kept.
        opts: The run's options (``nms_iou``, ``max_detections``).
    """
    opts = opts or {}
    for owner in (getattr(model, "roi_heads", None), getattr(model, "head", None), model):
        if owner is None:
            continue
        if hasattr(owner, "score_thresh"):
            owner.score_thresh = min(float(owner.score_thresh), threshold)
        if "nms_iou" in opts and hasattr(owner, "nms_thresh"):
            owner.nms_thresh = float(opts["nms_iou"])
        if "max_detections" in opts and hasattr(owner, "detections_per_img"):
            owner.detections_per_img = max(int(owner.detections_per_img), int(opts["max_detections"]))


def instance_masks(probabilities: Any, width: int, height: int, cut: float = MASK_THRESHOLD) -> list[Any]:
    """Boolean masks (reduced to at most ``MAX_MASK_SIDE`` pixels) of the ``(N, 1, H, W)`` mask output.

    Args:
        probabilities: Tensor of mask probabilities, shape ``(N, 1, H, W)``.
        width: Image width in pixels.
        height: Image height in pixels.
        cut: Probability from which a pixel is inside the object.

    Returns:
        One 2-D boolean array per detection.
    """
    step = mask_step(width, height)
    return [m[::step, ::step] for m in (probabilities[:, 0] > cut).cpu().numpy()]


def semantic_logits(
    model: Any,
    image: Any,
    size: int,
    mean: Any,
    std: Any,
    device: str,
    policy: str = fitting.LEGACY_RESIZE,
) -> Any:
    """Per-pixel logits of an image, at most ``MAX_MASK_SIDE`` pixels wide.

    The image is resized to the training size by the resize policy, like in evaluation, and the logits are
    taken back to the (reduced) size of the photo, where the argmax is made (``own_decode.semantic_maps``;
    pixels a centre crop cut are background).

    Args:
        model: The segmentation network, already on ``device`` and in eval mode.
        image: RGB ``PIL`` image.
        size: Side of the square the image is resized to for the network.
        mean: Per-channel mean used to normalise the image.
        std: Per-channel standard deviation used to normalise the image.
        device: Torch device name the model is on.
        policy: The resize policy the model was trained with (one of ``fitting.RESIZE_POLICIES``).

    Returns:
        The ``(1, classes, height, width)`` logits tensor on the (reduced) photo.
    """
    width, height = image.size
    step = mask_step(width, height)
    small = fitting.fit_image(image, size, policy)
    array = (np.asarray(small, dtype="float32") / 255.0 - np.array(mean, dtype="float32")) / np.array(
        std, dtype="float32"
    )
    batch = torch.from_numpy(array.transpose(2, 0, 1).copy()).unsqueeze(0).to(device)
    logits = model(batch)["out"]
    return fitting.unfit_map(logits, width, height, size, policy, (-(-width // step), -(-height // step)))


def detect(
    model: Any,
    image: Any,
    task: str,
    device: str,
    size: int = 0,
    policy: str = "",
    mask_threshold: float = MASK_THRESHOLD,
) -> dict[str, Any]:
    """Run a detector on a photo; boxes, keypoints and masks come back in photo pixels.

    Args:
        model: The detection network, already on ``device`` and in eval mode.
        image: RGB ``PIL`` image.
        task: ``detection``, ``keypoints`` or ``instance``.
        device: Torch device name the model is on.
        size: Side of the square input; 0 gives the photo as it is (the network resizes it).
        policy: The resize policy the model was trained with, used when ``size`` is given.
        mask_threshold: Probability from which a pixel is inside an instance's mask.

    Returns:
        ``boxes`` (``[x1, y1, x2, y2]``), ``labels`` and ``scores`` lists, ``keypoints`` (per detection, or
        ``None``) and ``masks`` (boolean arrays of at most ``MAX_MASK_SIDE`` pixels, or ``None``).
    """
    width, height = image.size
    shown = fitting.fit_image(image, size, policy) if size else image
    out = model([(pil_to_tensor(shown).float() / 255.0).to(device)])[0]
    boxes = out["boxes"].cpu().numpy()
    points = out["keypoints"].cpu().numpy() if task == "keypoints" and "keypoints" in out else None
    masks = None
    if size:
        boxes = fitting.unfit_boxes(boxes, width, height, size, policy)
        points = None if points is None else fitting.unfit_points(points, width, height, size, policy)
    if task == "instance":
        if size:
            step = mask_step(width, height)
            grid = (-(-width // step), -(-height // step))
            back = fitting.unfit_map(out["masks"], width, height, size, policy, grid)
            masks = list((back[:, 0] > mask_threshold).cpu().numpy())
        else:
            masks = instance_masks(out["masks"], width, height, mask_threshold)
    return {
        "boxes": boxes.tolist(),
        "labels": out["labels"].cpu().tolist(),
        "scores": out["scores"].cpu().tolist(),
        "keypoints": None if points is None else points.tolist(),
        "masks": masks,
    }


@dataclass
class Inference:
    """How one run predicts on a photo (the network or engine and what it needs).

    Attributes:
        task: kind of task.
        model: the network trained here (or built for an own checkpoint), or None for an engine.
        engine: the engine of an own model (``own_model``), or None.
        device: torch device name.
        size: side of the network's input (0: the photo as it is, for a detector saved before the policy).
        policy: the resize policy.
        transform: the evaluation transform of a classification or regression network, or None.
        mean: per-channel mean of a segmentation network.
        std: per-channel standard deviation of a segmentation network.
        mask_threshold: probability from which a pixel is inside an instance's mask.
        flip: whether every photo is also run flipped (test-time augmentation done here).
        pairs: the left/right keypoint pairs (None when not known).
        iou: overlap from which boxes of the two views (or of two tiles) are one object.
        tile_size: side of the tiles in pixels (0: the whole photo at once).
        tile_overlap: share of a tile the next one covers again.
        tile_full: also run the whole photo and merge it with the tiles.
        agnostic: tiles merge boxes of different classes too (``class_agnostic_nms``).
        floor: lowest score a tile's detection needs to be kept for the merge.
    """

    task: str
    model: Any
    engine: Any
    device: str
    size: int
    policy: str
    transform: Any = None
    mean: Any = None
    std: Any = None
    mask_threshold: float = MASK_THRESHOLD
    flip: bool = False
    pairs: list[list[int]] | None = None
    iou: float = 0.5
    tile_size: int = 0
    tile_overlap: float = 0.0
    tile_full: bool = False
    agnostic: bool = False
    floor: float = 0.0


def flips(tta: bool, task: str, engine: Any, pairs: list[list[int]] | None) -> bool:
    """How a run does its test-time augmentation: here by flipping, or inside Ultralytics.

    A YOLO detection checkpoint whose engine has Ultralytics' own augmentation gets it switched on
    (``engine.augment``); every other model is flipped here.

    Args:
        tta: whether the run asked for test-time augmentation.
        task: kind of task (a regression or oriented-box model is never flipped).
        engine: the engine of an own model, or None.
        pairs: the project's left/right keypoint pairs (None when not known).

    Returns:
        Whether each photo is also run flipped here.

    Raises:
        ValueError: a keypoint model to flip without the left/right pairs.
    """
    if not tta or task in ("regression", "obb"):  # oriented boxes are not mirrored
        return False
    if getattr(engine, "native_tta", False):
        engine.augment = True  # Ultralytics' own test-time augmentation (flips and scales)
        return False
    if task == "keypoints" and pairs is None:
        raise ValueError("Test-time augmentation of a keypoint model needs the project's left/right pairs.")
    return True


def infer(run: Inference, image: Any) -> dict[str, Any]:
    """The raw answer of the model on one photo.

    Args:
        run: how the run predicts.
        image: RGB ``PIL`` image.

    Returns:
        ``probabilities`` and ``logits`` (classification); ``outputs`` (regression); ``boxes``, ``labels``,
        ``scores``, ``keypoints`` and ``masks`` in photo pixels (detection kinds); ``logits``, ``shown``,
        ``classes_map`` and ``confidence`` (semantic segmentation).
    """
    if run.engine is not None:
        return dict(run.engine.run(image))
    if run.task == "semantic":
        logits = semantic_logits(run.model, image, run.size, run.mean, run.std, run.device, run.policy)
        return {"logits": logits, "shown": None, **own_decode.semantic_maps(logits)}
    if run.task in DETECTION_KINDS:
        return detect(run.model, image, run.task, run.device, run.size, run.policy, run.mask_threshold)
    outputs = run.model(run.transform(image).unsqueeze(0).to(run.device))
    if run.task == "regression":
        return {"outputs": outputs[0].cpu().tolist()}
    probabilities = torch.softmax(outputs, dim=1)[0].cpu().tolist()
    return {"probabilities": probabilities, "logits": outputs[0].cpu().tolist()}


def infer_views(run: Inference, image: Any) -> dict[str, Any]:
    """The answer on one photo, merged with the answer on its mirror image when the run flips (#325).

    Args:
        run: how the run predicts.
        image: RGB ``PIL`` image.

    Returns:
        The answer as :func:`infer` gives it.
    """
    found = infer(run, image)
    if not run.flip:
        return found
    flipped = infer(run, ImageOps.mirror(image))
    if run.task in DETECTION_KINDS:
        points = flipped.get("keypoints")
        order = None if run.pairs is None else tta.flip_order(len(points[0]) if points else 0, run.pairs)
        back = tta.mirror_detections(flipped, image.size[0], order)
        return tta.fuse_detections([found, back], run.iou)
    if run.task == "semantic":
        logits = tta.mean_maps(found["logits"], flipped["logits"])
        return {"logits": logits, "shown": found["shown"], **own_decode.semantic_maps(logits, found["shown"])}
    return tta.mean_scores(found, flipped)


def tile_setup(run: Inference, opts: dict[str, Any], floor: float) -> None:
    """Set how a run cuts photos into tiles (#331), refusing a kind of model that cannot be cut.

    Args:
        run: how the run predicts (its ``task`` already known); changed in place.
        opts: the run's options (``tile_size``, ``tile_overlap``, ``tile_full_image``,
            ``class_agnostic_nms``).
        floor: lowest score a detection of a tile needs to be kept for the merge.

    Raises:
        ValueError: tiles asked for a kind of model other than detection or instance segmentation.
    """
    size = int(opts.get("tile_size") or 0)
    if not size:
        return
    if run.task not in tiles.TILE_KINDS:
        raise ValueError(f"Tiles work with detection and instance segmentation models, not {run.task}.")
    run.tile_size, run.tile_overlap = size, float(opts.get("tile_overlap", TILE_OVERLAP))
    run.tile_full = bool(opts.get("tile_full_image", False))
    run.agnostic, run.floor = bool(opts.get("class_agnostic_nms", False)), floor


def infer_tiles(run: Inference, image: Any) -> dict[str, Any]:
    """The answer on one photo cut into tiles (#331), merged; with the whole photo when the run asks.

    Args:
        run: how the run predicts (``tile_size`` above 0).
        image: RGB ``PIL`` image.

    Returns:
        ``boxes``, ``labels``, ``scores``, ``keypoints`` (None) and ``masks`` (None, or per object the
        pieces ``tiles.paste`` draws on the photo).
    """
    width, height = image.size
    grid = tiles.tile_grid(width, height, run.tile_size, run.tile_overlap)
    views = [
        tiles.shift_detections(infer_views(run, image.crop(t)), t, width, height, run.floor) for t in grid
    ]
    if run.tile_full and len(grid) > 1:
        views.append(tiles.whole_photo(infer_views(run, image), width, height, run.floor))
    return tiles.merge(views, run.iou, run.agnostic)


def detection_answer(
    run: Inference, image: Any, classes: list[str | None], threshold: float, name: str, opts: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The labels and the confidence summary of a detector on one photo (whole, or by tiles).

    Args:
        run: how the run predicts.
        image: RGB ``PIL`` image.
        classes: project class names (index 0 of the list is class 1); ``None`` marks a class not to write.
        threshold: lowest confidence kept.
        name: name of the saved model, stored in each label.
        opts: the run's options (see :func:`select_detections`).

    Returns:
        The labels (:func:`detection_labels`) and the ``signals`` (:func:`detection_signals`).
    """
    width, height = image.size
    found = infer_tiles(run, image) if run.tile_size else infer_views(run, image)
    boxes, labels, scores = found["boxes"], found["labels"], found["scores"]
    picked = select_detections(boxes, labels, scores, width, height, classes, threshold, opts)
    masks = None if found["masks"] is None else [found["masks"][i] for i in picked]
    if masks is not None and run.tile_size:  # only the objects kept are drawn on the photo
        masks = [tiles.paste(pieces, width, height) for pieces in masks]
    written = detection_labels(
        [boxes[i] for i in picked],
        [labels[i] for i in picked],
        [scores[i] for i in picked],
        width,
        height,
        classes,
        threshold,
        name,
        None if found["keypoints"] is None else [found["keypoints"][i] for i in picked],
        masks,
        None if found.get("polygons") is None else [found["polygons"][i] for i in picked],
    )
    return written, detection_signals(boxes, labels, scores, width, height, classes, threshold, opts)


def predict(spec: dict[str, Any]) -> dict[str, int]:
    """Run the model over every item, emitting one ``prediction`` per image.

    Args:
        spec: The job spec (see the module docstring).

    Returns:
        Totals ``{"images", "objects", "unreadable"}``: images with at least one label, labels, and
        files that could not be read.

    Raises:
        ValueError: The task is not supported, the weights do not match the network, a regression model
            has no mean and spread of its targets, a keypoint model's test-time augmentation has no
            left/right pairs, or tiles were asked for a model that is not a detector or an instance
            segmentation model.
    """
    task, own, public = str(spec.get("task") or ""), spec.get("own"), spec.get("public")
    if not own and task not in KINDS:
        raise ValueError(f"Pre-annotation with {task} models is not available yet.")
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    threshold, name = float(spec["threshold"]), str(spec["model"])
    checkpoint: dict[str, Any] = {}
    engine: Any = None
    if own:  # a model trained elsewhere (#728): read safely, then run by its engine or a training worker
        loaded = own_model.open_model(own, device, threshold)
        emit("inspected", found=loaded.found, needs=loaded.needs)
        if loaded.needs:  # the person must say more about the model first: nothing runs
            return {"images": 0, "objects": 0, "unreadable": 0}
        task, engine, worker = loaded.kind, loaded.engine, loaded.worker
        model, checkpoint = loaded.network, loaded.meta
        mapping = own.get("mapping")  # none while the model is checked: its own category names
        classes: list[str | None] = [c if mapping is None else mapping.get(c) for c in loaded.categories]
        if task not in KINDS:
            raise ValueError(f"Pre-annotation with {task} models is not available yet.")
    elif public and public.get("queries") is not None:
        # an open-vocabulary model (#625): the texts of the project classes are what it looks for, and each
        # text's objects go to its class; it keeps candidates down to the floor of the confidence summary
        owners = list(public.get("query_classes") or public["queries"])
        classes = list(dict.fromkeys(owners))
        engine = open_vocab.open_engine(
            public["builder"],
            public["queries"],
            device,
            threshold * SIGNAL_FLOOR,
            [classes.index(c) for c in owners],
        )
    elif public and public.get("task") == "classification":
        # an ImageNet network of the catalogue (#728): built by the classification worker
        # (classification_model.py), which downloads its weights; it sees the photo as ImageNet is evaluated
        # (centre crop), and its 1000 categories become project classes through the mapping
        networks = importlib.import_module("classification_model")
        model = networks.imagenet_network(public["build"])
        mean, std = networks.normalisation(model)
        size = int(public["build"]["image_size"])
        checkpoint = {"image_size": size, "resize": "center_crop", "mean": mean, "std": std}
        classes = [public["mapping"].get(c) for c in public["categories"]]
    elif public and public.get("task") == "semantic":
        # a semantic network of the catalogue with torchvision's COCO-VOC weights (#728): built by the
        # segmentation worker (segmentation_model.py), which downloads them; the photo is letterboxed (its
        # shape kept) with the ImageNet normalisation, and channel 0 is the background, so the categories
        # after it become project classes
        data = importlib.import_module("segmentation_data")
        model = importlib.import_module("segmentation_model").voc_network(public["build"])
        size = int(public["build"]["image_size"])
        checkpoint = {"image_size": size, "resize": "letterbox", "mean": data.MEAN, "std": data.STD}
        classes = [public["mapping"].get(c) for c in public["categories"][1:]]
    elif public:
        # a public pretrained detector (also keypoints, instance masks): torchvision downloads its weights
        # (into the run's temporary folder, removed afterwards); its categories become project classes through
        # the mapping
        model = getattr(torchvision.models.detection, public["builder"])(weights="DEFAULT")
        classes = [public["mapping"].get(c) for c in public["categories"][1:]]
    else:
        # a regression network is a classification network with one output per target (#619)
        worker = importlib.import_module("classification" if task == "regression" else spec["worker"])
        # weights_only=False: best.pt is written by ActiveLabel's own training (never a downloaded file)
        checkpoint = torch.load(spec["checkpoint"], map_location="cpu", weights_only=False)
        build = {**spec["build"], "num_keypoints": checkpoint.get("num_keypoints") or 0}
        built = worker.build_model(build, False)
        model = built[0] if isinstance(built, tuple) else built
        result = model.load_state_dict(checkpoint["state_dict"], strict=False)
        bad = [k for k in result.missing_keys if not k.endswith("num_batches_tracked")]
        if bad or [k for k in result.unexpected_keys if not k.startswith("aux_classifier.")]:
            raise ValueError("The weights do not match the network.")
        classes = list(spec["classes"])
        if task == "regression" and not (checkpoint.get("target_mean") and checkpoint.get("target_std")):
            raise ValueError("This regression model has no mean and spread of its targets: train it again.")
    keep = spec.get("keep")
    if (
        keep is not None
    ):  # classes not chosen for the run are dropped like categories the project does not use
        classes = [c if c in keep else None for c in classes]
    opts = dict(spec.get("options") or {})
    if engine is None:
        model.to(device).eval()
        if task in DETECTION_KINDS:
            tune_detector(model, threshold, opts)
    # the resize policy saved with the weights; a model saved before it existed has none
    policy = str(checkpoint.get("resize") or "")
    size = int(checkpoint.get("image_size") or 0) if policy else 0
    run = Inference(task, None if engine is not None else model, engine, device, size, policy)
    if engine is None and task not in DETECTION_KINDS:
        run.size = int(checkpoint.get("image_size") or spec["build"]["params"]["image_size"])
        run.policy = policy or fitting.LEGACY_RESIZE
        run.mean, run.std = checkpoint.get("mean") or worker.MEAN, checkpoint.get("std") or worker.STD
        if task in ("classification", "regression"):
            run.transform = worker.eval_transform(run.size, run.policy, run.mean, run.std)
    run.mask_threshold = float(opts.get("mask_threshold", MASK_THRESHOLD))
    if hasattr(engine, "mask_threshold"):  # an own segmentation model draws its masks itself
        engine.mask_threshold = run.mask_threshold
    run.iou, run.pairs = float(opts.get("nms_iou", 0.5)), spec.get("flip_pairs")
    run.flip = flips(bool(opts.get("tta")), task, engine, run.pairs)
    tile_setup(run, opts, threshold * SIGNAL_FLOOR)
    items = spec["items"]
    totals = {"images": 0, "objects": 0, "unreadable": 0}
    with torch.no_grad():
        for step, item in enumerate(items, start=1):
            extra: dict[str, Any] = {}
            try:
                with Image.open(item["path"]) as opened:
                    # boxes must fit the photo as shown (EXIF rotation applied), like the labels
                    image = (ImageOps.exif_transpose(opened) or opened).convert("RGB")
            except (OSError, ValueError) as exc:  # a corrupt or missing file: the others go on
                totals["unreadable"] += 1
                emit("skipped", id=item["id"], message=str(exc) or type(exc).__name__)
                emit("progress", step=step, steps=len(items))
                continue
            # with TTA: the merged answer (a detector's is made by detection_answer, also by tiles)
            found = {} if task in DETECTION_KINDS else infer_views(run, image)
            if task == "semantic":
                labels = semantic_labels(found["classes_map"], found["confidence"], classes, threshold, name)
                extra["signals"] = {"confidence": round(float(np.mean(found["confidence"])), SIGNAL_DIGITS)}
            elif task in DETECTION_KINDS:  # the signals summarise the merged answer too
                labels, extra["signals"] = detection_answer(run, image, classes, threshold, name, opts)
            elif task == "regression":
                labels = regression_labels(
                    found["outputs"],
                    [c or "" for c in classes],
                    checkpoint["target_mean"],
                    checkpoint["target_std"],
                    name,
                )
            else:
                labels = classification_labels(
                    found["probabilities"],
                    [c or "" for c in classes],
                    threshold,
                    name,
                    float(opts.get("margin", 0.0)),
                )
                extra["signals"] = classification_signals(found["probabilities"])
                if spec.get("logits"):  # the label checks (mistakenness, hardness) read the raw outputs
                    extra["logits"] = [float(x) for x in found["logits"]]
            totals["images"] += 1 if labels else 0
            totals["objects"] += len(labels)
            emit("prediction", id=item["id"], labels=labels, **extra)
            emit("progress", step=step, steps=len(items))
    return totals


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        totals = predict(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        emit("error", message=str(exc) or type(exc).__name__, **run_failures.coded(exc))
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=totals)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    sys.exit(main(sys.argv))
