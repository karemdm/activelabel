"""The label check of an image with objects (#881, #900): missing, spurious and wrong-class objects.

The labels of an image and the objects a saved model finds in it are paired by overlap, with the matching the
trainings use for their confusion matrix (:func:`activelabel.training.workers.curves.match_image`: the most
confident detection first, each with the free object it overlaps most at IoU 0.5, of its own class when there
is one) and the same overlap measures as the mAP (:mod:`activelabel.training.workers.coco_metrics`: box IoU,
mask IoU for polygons, OKS for poses). Then:

- a **spurious** label has no detection at all: the model does not see the object;
- a **missing** object is a detection of at least :data:`MISSING_CONFIDENCE` that matches no label: the model
  is sure of an object nobody drew;
- a **wrong class** is a label whose detection is of another class: its mistakenness is the confidence of
  that detection, ``(1 + confidence) / 2``, as FiftyOne Brain's rule (so the checks made with the Brain stay
  comparable).

Everything is numpy and Pillow, with no FiftyOne. The coordinates are the relative ones of the labels: the IoU
of boxes and polygons does not depend on the image size; the OKS of a pose is measured on the relative frame.
"""

from __future__ import annotations

from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from activelabel.curation.label_check import scores as label_scores
from activelabel.labels.geometry import label_box
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.training.workers import coco_metrics, curves

#: Lowest IoU of a detection and a label that belong together (the trainings' ``curves.CURVE_IOU``).
MATCH_IOU = curves.CURVE_IOU
#: A detection that matches no label is a *missing* object from this confidence on (FiftyOne Brain's value).
MISSING_CONFIDENCE = 0.95
#: Mistakenness of an image none of whose labels has a detection to compare with (Brain's value, below 0).
NO_MATCH = -1.0
#: Polygons are compared as masks of this many pixels per side.
MASK_SIZE = 128
#: What a flagged object is (the ``kind`` of an entry of ``objects``).
SPURIOUS, MISSING, WRONG_CLASS = "spurious", "missing", "wrong_class"
KINDS = (SPURIOUS, MISSING, WRONG_CLASS)
Rings = list[list[list[float]]]


def _corners(label: Label) -> list[float]:
    """The box ``[x1, y1, x2, y2]`` of an object, from its box or else from the extent of its drawing.

    Args:
        label: An object.

    Returns:
        The corners (relative); a zero box for an object without any shape.
    """
    box = label_box(label)
    if box is None:
        return [0.0, 0.0, 0.0, 0.0]
    x, y, w, h = box
    return [x, y, x + w, y + h]


def _mask(label: Label) -> Any:
    """The mask of an object on a ``MASK_SIZE`` square: its polygons less its holes, or its box without them.

    Args:
        label: An object.

    Returns:
        The ``(MASK_SIZE, MASK_SIZE)`` array (above 0 inside).
    """
    x1, y1, x2, y2 = _corners(label)
    rings = label.polygons or [[[x1, y1], [x2, y1], [x2, y2], [x1, y2]]]
    image = Image.new("L", (MASK_SIZE, MASK_SIZE), 0)
    draw = ImageDraw.Draw(image)
    for ring in rings:
        if len(ring) >= 3:
            draw.polygon([(p[0] * MASK_SIZE, p[1] * MASK_SIZE) for p in ring], fill=255)
    for ring in label.holes or [] if label.polygons else []:
        if len(ring) >= 3:
            draw.polygon([(p[0] * MASK_SIZE, p[1] * MASK_SIZE) for p in ring], fill=0)
    return np.asarray(image)


def _points(labels: list[Label], count: int) -> Any:
    """The ``(objects, count, 3)`` array of the points of a pose (a point not drawn has visibility 0).

    Args:
        labels: The objects.
        count: How many points to keep per object.

    Returns:
        The array of ``[x, y, visibility]``.
    """
    out = np.zeros((len(labels), count, 3))
    for n, label in enumerate(labels):
        for k, point in enumerate((label.keypoints or [])[:count]):
            out[n, k, : len(point)] = point[:3]
    return out


def overlaps(
    task: Task, predicted: list[Label], truth: list[Label], size: tuple[int, int] | None = None
) -> Any:
    """How much each detection overlaps each label, in the measure of the task.

    IoU does not change when the width and height are scaled apart, OKS does: the distances and the area of a
    pose are measured in pixels when ``size`` is given, as in COCO (relative coordinates would weigh an
    error along the longer side of the image less).

    Args:
        task: The task of the project: boxes (IoU), segmentation (mask IoU) or keypoints (OKS).
        predicted: The detections.
        truth: The labels.
        size: ``(width, height)`` of the image, for the OKS (None: relative coordinates).

    Returns:
        The ``(detections, labels)`` matrix.
    """
    if task is Task.SEGMENTATION:
        masks = [
            np.array([_mask(lb) for lb in group]).reshape(-1, MASK_SIZE, MASK_SIZE)
            for group in (predicted, truth)
        ]
        return coco_metrics.mask_iou(*masks)
    boxes = [np.array([_corners(lb) for lb in group]).reshape(-1, 4) for group in (predicted, truth)]
    if task is not Task.KEYPOINTS:
        return coco_metrics.box_iou(*boxes)
    count = max(len(lb.keypoints or []) for lb in [*predicted, *truth])
    width, height = size or (1, 1)
    gt_boxes = boxes[1] * np.array([width, height, width, height], dtype=float)
    points = [_points(group, count) * np.array([width, height, 1.0]) for group in (predicted, truth)]
    areas = (
        coco_metrics.KEYPOINT_AREA_FACTOR
        * (gt_boxes[:, 2] - gt_boxes[:, 0])
        * (gt_boxes[:, 3] - gt_boxes[:, 1])
    )
    return coco_metrics.oks_matrix(points[0], points[1], areas, gt_boxes)


def _class_ids(predicted: list[Label], truth: list[Label]) -> tuple[Any, Any]:
    """The classes of the detections and of the labels as numbers (the same name, the same number).

    Args:
        predicted: The detections.
        truth: The labels.

    Returns:
        ``(detection classes, label classes)``.
    """
    ids: dict[str, int] = {}
    for lb in [*truth, *predicted]:
        ids.setdefault(lb.label, len(ids))
    return (
        np.array([ids[lb.label] for lb in predicted], dtype=int),
        np.array([ids[lb.label] for lb in truth], dtype=int),
    )


def _flag(
    kind: str, index: int, label: Label, score: float | None, predicted: str | None = None
) -> dict[str, Any]:
    """One flagged object.

    Args:
        kind: One of :data:`KINDS`.
        index: Position of the object among the labels (a missing object: among the detections).
        label: The object.
        score: Confidence of the detection concerned (None for a spurious label: it has none).
        predicted: The class the detection gives to a wrong-class label.

    Returns:
        ``{"kind", "index", "label", "score"}`` plus ``predicted`` when given.
    """
    flag: dict[str, Any] = {
        "kind": kind,
        "index": index,
        "label": label.label,
        "score": None if score is None else round(score, 6),
    }
    if predicted is not None:
        flag["predicted"] = predicted
    return flag


def check_image(task: Task, predicted: list[Label], truth: list[Label]) -> dict[str, Any]:
    """What the model's detections say about the labels of one image.

    Args:
        task: The task of the project (``detection``, ``segmentation`` or ``keypoints``).
        predicted: The model's detections of the image, each with its ``score`` (a detection without one
            counts as sure).
        truth: The labels of the image.

    Returns:
        ``{"mistakenness", "missing", "spurious", "wrong_class", "objects"}``: ``mistakenness`` is the
        highest of the values of the labels that have a detection (above 0.5 for a wrong class, below it
        for a label the model agrees with; :data:`NO_MATCH` when no label has a detection), the others are
        counts and ``objects`` lists the flagged ones (:func:`_flag`).
    """
    scores = np.array([1.0 if lb.score is None else lb.score for lb in predicted], dtype=float)
    pairs: dict[int, int] = {}
    if predicted and truth:
        kinds, truth_kinds = _class_ids(predicted, truth)
        pairs = curves.match_image(
            scores, kinds, truth_kinds, overlaps(task, predicted, truth), 0.0, MATCH_IOU
        )
    by_truth = {j: i for i, j in pairs.items()}
    flags: list[dict[str, Any]] = []
    values: list[float] = []
    for j, label in enumerate(truth):
        i = by_truth.get(j)
        if i is None:
            flags.append(_flag(SPURIOUS, j, label, None))
            continue
        agrees = predicted[i].label == label.label
        values.append(float(label_scores.class_mistakenness(agrees, scores[i])))
        if not agrees:
            flags.append(_flag(WRONG_CLASS, j, label, float(scores[i]), predicted[i].label))
    flags += [
        _flag(MISSING, i, label, float(scores[i]))
        for i, label in enumerate(predicted)
        if i not in pairs and scores[i] > MISSING_CONFIDENCE
    ]
    count = {kind: sum(f["kind"] == kind for f in flags) for kind in KINDS}
    return {
        "mistakenness": round(max(values), 6) if values else NO_MATCH,
        "missing": count[MISSING],
        "spurious": count[SPURIOUS],
        "wrong_class": count[WRONG_CLASS],
        "objects": flags,
    }
