"""The numbers of a keypoints evaluation (#960): the OKS of each pose and the worst images.

FiftyOne has no evaluation of poses here, so :mod:`activelabel.curation.evaluation.fiftyone` measures them
with these functions. The poses a person drew in an image are paired with the model's with the matching of
the label check and of the keypoint mAP of the trainings
(:func:`activelabel.curation.label_check.objects.overlaps` gives the OKS of
:func:`activelabel.training.workers.coco_metrics.oks_matrix`, and
:func:`activelabel.training.workers.curves.match_image` pairs the most confident pose first). A pose with no
pair scores 0. The score of an image is the mean OKS of its poses; the worst images have the lowest.
As in COCO, the OKS is measured in pixels and every predicted point counts with its position, also the ones
the model is not sure it sees (the evaluation asks the model for all of them).
"""

from __future__ import annotations

from typing import Any

import numpy as np

from activelabel.curation.label_check.objects import overlaps
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.training.workers import curves

#: OKS from which a pose counts as found, for the share of the metrics (COCO's lowest threshold).
FOUND_OKS = 0.5


def poses(labels: list[Label]) -> list[Label]:
    """The objects with at least one labeled point.

    Args:
        labels: The objects of an image.

    Returns:
        Those whose keypoints have a visible (or occluded but labeled) point.
    """
    return [lb for lb in labels if any(len(k) > 2 and k[2] > 0 for k in lb.keypoints or [])]


def pose_oks(predicted: list[Label], truth: list[Label], size: tuple[int, int] | None = None) -> list[float]:
    """The OKS of each pose a person drew in one image, with the model's pose paired to it.

    Args:
        predicted: The model's poses of the image (each with its ``score``; none counts as sure).
        truth: The poses a person drew (:func:`poses`).
        size: ``(width, height)`` of the image: the OKS is measured in pixels (None: relative coordinates).

    Returns:
        One OKS per pose of ``truth``, in its order; 0 for a pose with no pair.
    """
    if not truth:
        return []
    if not predicted:
        return [0.0] * len(truth)
    similarity = np.asarray(overlaps(Task.KEYPOINTS, predicted, truth, size), dtype=float)
    scores = np.array([1.0 if lb.score is None else lb.score for lb in predicted], dtype=float)
    names: dict[str, int] = {}
    kinds = np.array([names.setdefault(lb.label, len(names)) for lb in predicted], dtype=int)
    truth_kinds = np.array([names.setdefault(lb.label, len(names)) for lb in truth], dtype=int)
    pairs = curves.match_image(scores, kinds, truth_kinds, similarity, 0.0, 0.0)
    out = [0.0] * len(truth)
    for detection, pose in pairs.items():
        out[pose] = float(similarity[detection, pose])
    return out


def evaluate_poses(
    truth: dict[str, list[Label]],
    predictions: dict[str, list[Label]],
    sizes: dict[str, tuple[int, int]] | None = None,
) -> tuple[dict[str, float], dict[str, Any]]:
    """The score of each image and the metrics of the evaluation.

    Args:
        truth: Image id to the objects a person drew (images without a pose are left out).
        predictions: Image id to the model's poses.
        sizes: Image id to its ``(width, height)`` (an image without one is measured in relative coordinates).

    Returns:
        ``(scores, metrics)``: image id to its mean OKS, and ``{"oks", "found", "poses"}``: the mean OKS
        of every pose, the share of poses at :data:`FOUND_OKS` or more and how many poses there are.
    """
    scores: dict[str, float] = {}
    every: list[float] = []
    for image_id, labels in truth.items():
        found = pose_oks(poses(predictions.get(image_id, [])), poses(labels), (sizes or {}).get(image_id))
        if found:
            scores[image_id] = round(sum(found) / len(found), 6)
            every += found
    metrics = {
        "oks": round(sum(every) / len(every), 6) if every else None,
        "found": round(sum(1 for v in every if v >= FOUND_OKS) / len(every), 6) if every else None,
        "poses": len(every),
    }
    return scores, metrics


def worst(scores: dict[str, float], limit: int) -> list[str]:
    """The images with the lowest mean OKS, the worst first, only those under :data:`FOUND_OKS`.

    An image at the bar or above has its poses found: listing it among the worst (an OKS of 0.77 next to
    0.1) would hide the images that need a look.

    Args:
        scores: Image id to its mean OKS.
        limit: How many to list at most.

    Returns:
        Image ids.
    """
    scored = sorted((score, image_id) for image_id, score in scores.items() if score < FOUND_OKS)
    return [image_id for _, image_id in scored[:limit]]
