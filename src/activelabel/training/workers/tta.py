"""Test-time augmentation (#325): the photo and its mirror image, and the two answers merged.

``predict.py`` runs a model on the photo and on the photo flipped left to right, takes the second answer back
to the photo (:func:`mirror_detections`, :func:`mirror_map`) and merges the two the way each kind of task
allows:

- classification: the probabilities (and the logits) are averaged (:func:`mean_scores`);
- detection, keypoints and instance segmentation: the boxes of both views go through weighted boxes fusion
  (:func:`fuse_detections`): boxes of one class that overlap more than the NMS IoU become one, its corners
  the average weighted by the scores and its score the mean over the two views (an object only one view
  found keeps half its score). Keypoints are averaged the same way and masks by a weighted vote. A flipped
  person's left wrist is its right wrist: the keypoints swap places with the project's left/right pairs
  (:func:`flip_order`), so a keypoint model needs them;
- semantic segmentation: the logits of each pixel are averaged (:func:`mirror_map`, then the mean).

Coordinates are photo pixels, continuous from 0 to the width: a flip sends ``x`` to ``width - x``.

Standalone like the workers: it runs in the training environment, which has no ActiveLabel.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import torch

#: Views of a flip test-time augmentation: the photo and its mirror image.
VIEWS = 2


def flip_order(count: int, pairs: list[list[int]] | None) -> list[int]:
    """Where each keypoint goes when the photo is flipped: its twin of a left/right pair, or itself.

    Args:
        count: keypoints per object.
        pairs: the left/right pairs (0-based indexes); a pair naming a point past ``count`` is ignored.

    Returns:
        For each point, the index of the point that takes its place after the flip.
    """
    order = list(range(count))
    for a, b in pairs or []:
        if 0 <= a < count and 0 <= b < count:
            order[a], order[b] = b, a
    return order


def mirror_boxes(boxes: list[list[float]], width: int) -> list[list[float]]:
    """Boxes found on the flipped photo, back on the photo.

    Args:
        boxes: ``[x1, y1, x2, y2]`` in pixels of the flipped photo.
        width: photo width in pixels.

    Returns:
        The boxes on the photo (``x1`` still the left side).
    """
    return [[width - float(b[2]), float(b[1]), width - float(b[0]), float(b[3])] for b in boxes]


def mirror_points(points: list[list[list[float]]], width: int, order: list[int]) -> list[list[list[float]]]:
    """Keypoints found on the flipped photo, back on the photo, each in the place of its twin.

    Args:
        points: per object, ``[x, y, visibility]`` per keypoint, in pixels of the flipped photo.
        width: photo width in pixels.
        order: :func:`flip_order` of the model's keypoints.

    Returns:
        The keypoints on the photo, in the model's order.
    """
    out = []
    for obj in points:
        moved = [[width - float(p[0]), float(p[1]), *[float(v) for v in p[2:]]] for p in obj]
        out.append([moved[order[i]] for i in range(len(moved))])
    return out


def mirror_detections(found: dict[str, Any], width: int, order: list[int] | None) -> dict[str, Any]:
    """A detector's answer on the flipped photo, taken back to the photo.

    Args:
        found: ``boxes``, ``labels``, ``scores``, ``keypoints`` (or None) and ``masks`` (or None) of the
            flipped photo, as ``predict.detect`` gives them.
        width: photo width in pixels.
        order: :func:`flip_order` of the keypoints (needed only when there are keypoints).

    Returns:
        The same fields on the photo.

    Raises:
        ValueError: keypoints without an ``order`` (the left/right pairs are not known).
    """
    points = found.get("keypoints")
    if points is not None and order is None:
        raise ValueError("Flipping keypoints needs the project's left/right keypoint pairs.")
    masks = found.get("masks")
    return {
        "boxes": mirror_boxes(found["boxes"], width),
        "labels": list(found["labels"]),
        "scores": list(found["scores"]),
        "keypoints": None if points is None or order is None else mirror_points(points, width, order),
        "masks": None if masks is None else [np.ascontiguousarray(np.fliplr(np.asarray(m))) for m in masks],
    }


def _iou(box: list[float], other: list[float]) -> float:
    """Intersection over union of two boxes.

    Args:
        box: ``[x1, y1, x2, y2]``.
        other: ``[x1, y1, x2, y2]``.

    Returns:
        The IoU (0 when they do not touch).
    """
    w = min(box[2], other[2]) - max(box[0], other[0])
    h = min(box[3], other[3]) - max(box[1], other[1])
    inter = max(w, 0.0) * max(h, 0.0)
    union = (box[2] - box[0]) * (box[3] - box[1]) + (other[2] - other[0]) * (other[3] - other[1]) - inter
    return inter / union if union > 0 else 0.0


def _clusters(views: list[dict[str, Any]], iou: float) -> list[list[tuple[int, int]]]:
    """Groups of detections of one class that overlap more than ``iou`` (best score first).

    A detection joins the group whose highest-scoring box it overlaps most, when that is above ``iou``.

    Args:
        views: the answers of each view (``boxes``, ``labels``, ``scores``).
        iou: the overlap from which two boxes are one object.

    Returns:
        Each group as ``(view, index)`` pairs; the first one is the highest-scoring detection of the group.
    """
    found = [(float(v["scores"][i]), n, i) for n, v in enumerate(views) for i in range(len(v["scores"]))]
    groups: list[list[tuple[int, int]]] = []
    for _score, n, i in sorted(found, key=lambda f: -f[0]):
        label, box = int(views[n]["labels"][i]), views[n]["boxes"][i]
        best, best_iou = None, iou
        for group in groups:
            head_view, head = group[0]
            if int(views[head_view]["labels"][head]) != label:
                continue
            overlap = _iou(box, views[head_view]["boxes"][head])
            if overlap > best_iou:
                best, best_iou = group, overlap
        if best is None:
            groups.append([(n, i)])
        else:
            best.append((n, i))
    return groups


def fuse_detections(views: list[dict[str, Any]], iou: float) -> dict[str, Any]:
    """Weighted boxes fusion of the answers of several views of one photo.

    Args:
        views: per view, ``boxes`` (photo pixels), ``labels``, ``scores``, ``keypoints`` and ``masks`` (None
            or one entry per box; the masks of every view have the same shape).
        iou: the overlap from which two boxes of a class are one object (the run's NMS IoU).

    Returns:
        ``boxes``, ``labels``, ``scores``, ``keypoints`` and ``masks`` of the merged objects, in the order
        of their best detection: corners and keypoints averaged with the scores as weights, a pixel inside a
        mask when the weighted vote reaches half, the visibility of a keypoint the highest one, and the score
        the sum of the group's scores over the number of views (at most the best score).
    """
    has_points = all(v.get("keypoints") is not None for v in views)
    has_masks = all(v.get("masks") is not None for v in views)
    out: dict[str, Any] = {"boxes": [], "labels": [], "scores": [], "keypoints": None, "masks": None}
    points_out: list[Any] = []
    masks_out: list[Any] = []
    for group in _clusters(views, iou):
        weights = np.array([float(views[n]["scores"][i]) for n, i in group])
        share = weights / weights.sum() if weights.sum() > 0 else np.full(len(group), 1.0 / len(group))
        boxes = np.array([views[n]["boxes"][i] for n, i in group], dtype="float64")
        out["boxes"].append((share[:, None] * boxes).sum(0).tolist())
        out["labels"].append(int(views[group[0][0]]["labels"][group[0][1]]))
        out["scores"].append(float(min(weights.sum() / len(views), weights.max())))
        if has_points:
            points = np.array([views[n]["keypoints"][i] for n, i in group], dtype="float64")
            merged = (share[:, None, None] * points).sum(0)
            if points.shape[-1] > 2:
                merged[:, 2:] = points[:, :, 2:].max(0)
            points_out.append(merged.tolist())
        if has_masks:
            stack = np.array([views[n]["masks"][i] for n, i in group], dtype="float64")
            masks_out.append((share[:, None, None] * stack).sum(0) >= 0.5)
    if has_points:
        out["keypoints"] = points_out
    if has_masks:
        out["masks"] = masks_out
    return out


def mean_scores(plain: dict[str, Any], flipped: dict[str, Any]) -> dict[str, Any]:
    """A classifier's answers on the photo and on its mirror image, averaged.

    Args:
        plain: ``probabilities`` (and ``logits``) of the photo.
        flipped: the same of the flipped photo.

    Returns:
        The mean ``probabilities`` and ``logits`` (``logits`` only when both views have them).
    """
    probabilities = (np.asarray(plain["probabilities"]) + np.asarray(flipped["probabilities"])) / VIEWS
    out: dict[str, Any] = {"probabilities": probabilities.tolist()}
    if plain.get("logits") is not None and flipped.get("logits") is not None:
        out["logits"] = ((np.asarray(plain["logits"]) + np.asarray(flipped["logits"])) / VIEWS).tolist()
    return out


def mirror_map(logits: Any) -> Any:
    """Per-pixel logits of the flipped photo, back on the photo (the last axis is the width).

    Args:
        logits: tensor ``(..., height, width)``.

    Returns:
        The tensor flipped back left to right.
    """
    return torch.flip(logits, dims=[-1])


def mean_maps(plain: Any, flipped: Any) -> Any:
    """Per-pixel logits of the photo and of its mirror image, averaged on the photo.

    Args:
        plain: tensor ``(..., height, width)`` of the photo.
        flipped: the same of the flipped photo (not yet flipped back).

    Returns:
        The mean tensor.
    """
    return (plain + mirror_map(flipped)) / VIEWS
