"""The labels and signals of the pre-annotation worker (``predict.py``) from a model's answer.

The class of an image (with the margin over the next one), the values of a regression, the regions of a
semantic map, the objects of a detector (boxes, polygons of the masks, keypoints) kept by confidence and
overlap, and the signals (confidence, margin, entropy) that rank the images for active learning.

Standalone like the other workers (it runs in the training environment, which has no ActiveLabel), so it keeps
its own ``_clamp`` instead of importing ``activelabel.labels.model.clamp01``.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

MASK_THRESHOLD = 0.5  # instance mask probability that counts as inside the object
POINT_THRESHOLD = 0.5  # confidence of a keypoint from which it is marked as visible
SIGNAL_FLOOR = (
    0.5  # the confidence summary keeps candidate objects down to this share of the minimum confidence
)
SIGNAL_DIGITS = 4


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


def _keypoint(point: list[float], width: int, height: int, threshold: float) -> list[float]:
    """One predicted keypoint as a relative ``[x, y, v]``: visible (2) from ``threshold``, else ``[0, 0, 0]``.

    Args:
        point: ``[x, y]`` in pixels, with the point's confidence (0 to 1) as a third value when known.
        width: Image width in pixels.
        height: Image height in pixels.
        threshold: Lowest confidence of a visible point.

    Returns:
        The point relative to the image, or ``[0, 0, 0]`` (not marked) below the threshold.
    """
    if len(point) > 2 and float(point[2]) < threshold:
        return [0, 0, 0]
    return [round(_clamp(point[0] / width), 6), round(_clamp(point[1] / height), 6), 2]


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
    point_threshold: float = POINT_THRESHOLD,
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
        keypoints: Per detection, a list of ``[x, y, confidence]`` points in pixels (optional); a point
            below ``point_threshold`` is written as not marked (``[0, 0, 0]``), the others as visible.
        masks: One boolean 2-D array per detection, any resolution; adds a ``mask`` to each object
            (optional).
        polygons: Per detection, the ``[x, y]`` corners of its oriented box in pixels; adds them as the
            object's one ring of ``polygons`` (optional).
        point_threshold: Lowest confidence of a keypoint marked as visible.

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
            item["keypoints"] = [_keypoint(p, width, height, point_threshold) for p in keypoints[i]]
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
