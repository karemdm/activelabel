"""Evaluation of the detection worker: COCO mAP, keypoint PCK and the scores of an epoch."""

from __future__ import annotations

from typing import Any

import numpy as np

try:
    from activelabel.training.workers import curves
    from activelabel.training.workers.coco_metrics import DetectionEvaluation, box_iou
    from activelabel.training.workers.scores import EVAL_SCORE_THRESH
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import curves  # type: ignore[no-redef]
    from coco_metrics import DetectionEvaluation, box_iou  # type: ignore[no-redef]
    from scores import EVAL_SCORE_THRESH  # type: ignore[no-redef]


Array = Any


def get_score_thresh(model: Any) -> float | None:
    """Lowest score a detection needs to be returned (see :func:`set_score_thresh`).

    Args:
        model: The torchvision detection model.

    Returns:
        The model's current score threshold, or None when the model has none.
    """
    holder = model.roi_heads if hasattr(model, "roi_heads") else model
    value = getattr(holder, "score_thresh", None)
    return None if value is None else float(value)


def set_score_thresh(model: Any, value: float) -> None:
    """Lowest score a detection needs to be returned.

    Args:
        model: The torchvision detection model, changed in place.
        value: The score threshold.
    """
    if hasattr(model, "roi_heads"):
        model.roi_heads.score_thresh = value
    else:
        model.score_thresh = value


def match_pairs(
    pred_boxes: Array,
    pred_scores: Array,
    pred_labels: Array,
    gt_boxes: Array,
    gt_labels: Array,
    threshold: float = 0.5,
) -> list[tuple[int, int]]:
    """Greedy ``(prediction, ground truth)`` pairs of the same class with IoU at least ``threshold``.

    Args:
        pred_boxes: Predicted boxes, xyxy.
        pred_scores: Confidence of each prediction (higher scores pick first).
        pred_labels: Class of each prediction.
        gt_boxes: Ground-truth boxes, xyxy.
        gt_labels: Class of each ground-truth object.
        threshold: Lowest IoU for a pair.

    Returns:
        The ``(prediction index, ground-truth index)`` pairs.
    """
    ious = box_iou(pred_boxes, gt_boxes)
    used: set[int] = set()
    pairs = []
    for i in np.argsort(-np.asarray(pred_scores), kind="stable"):
        best, best_iou = -1, threshold
        for j in range(len(gt_labels)):
            if j in used or pred_labels[i] != gt_labels[j] or ious[i, j] < best_iou:
                continue
            best, best_iou = j, ious[i, j]
        if best >= 0:
            used.add(best)
            pairs.append((int(i), best))
    return pairs


def pck_counts(
    pred: dict[str, Array], gt: dict[str, Array], min_score: float = 0.5, alpha: float = 0.1
) -> tuple[int, int]:
    """``(correct, total)`` keypoints of an image for PCK@alpha.

    A labeled point is correct when the matching prediction (same class, box IoU of 0.5) has it
    within ``alpha`` times the longer side of the ground-truth box; unmatched objects count as wrong.

    Args:
        pred: Predictions of the image: ``boxes``, ``scores``, ``labels`` and ``keypoints``.
        gt: Ground truth of the image: ``boxes``, ``labels`` and ``keypoints``.
        min_score: Predictions below this score are ignored.
        alpha: Fraction of the longer box side allowed as distance.

    Returns:
        ``(correct, total)`` counts of labeled points.
    """
    gt_kps = gt["keypoints"]
    visible = gt_kps[..., 2] > 0
    total = int(visible.sum())
    keep = np.asarray(pred["scores"]) >= min_score
    if not total or not keep.any():
        return 0, total
    boxes, labels, kps = pred["boxes"][keep], pred["labels"][keep], pred["keypoints"][keep]
    pairs = match_pairs(boxes, pred["scores"][keep], labels, gt["boxes"], gt["labels"])
    correct = 0
    for i, j in pairs:
        side = max(gt["boxes"][j][2] - gt["boxes"][j][0], gt["boxes"][j][3] - gt["boxes"][j][1])
        distance = np.linalg.norm(kps[i][:, :2] - gt_kps[j][:, :2], axis=1)
        correct += int(((distance <= alpha * side) & visible[j]).sum())
    return correct, total


def evaluate(
    model: Any,
    loader: Any,
    spec: dict[str, Any],
    device: str,
    torch: Any,
    threshold: float | None = None,
    keep_hits: bool = False,
    evaluations: list[Any] | None = None,
) -> dict[str, Any]:
    """Box mAP (plus mask mAP for instance; keypoint OKS mAP and PCK@0.1 for keypoints) of a loader.

    The model returns every detection while it is evaluated (score threshold ``EVAL_SCORE_THRESH``, at
    most its ``detections_per_img``, 100 by default, per image), as in the COCO protocol: the user's
    ``score_thresh`` is put back afterwards and only limits what a saved model shows or pre-annotates.

    Args:
        model: The detection model (put in eval mode here).
        loader: Data loader of ``(images, targets)`` batches.
        spec: The job spec (``task``, ``classes`` and, for keypoints, ``keypoint_sigmas``).
        device: Torch device name.
        torch: The torch module.
        threshold: The confidence suggested by the validation part, when this is another part (the test);
            ``None`` for the validation part, which suggests its own.
        keep_hits: also give the detections and objects of each image (``image_hits``, see
            ``DetectionEvaluation.image_hits``), for the interval of the test mAP (#964).
        evaluations: when given, the evaluation of the part is appended to it: the worker keeps the one of
            the best epoch for the intervals of the validation part (#4235).

    Returns:
        ``map50``, ``map50_95``, ``per_class`` and ``curves`` (precision x recall and F1 x confidence of each
        class) plus, by task, the ``mask_*`` or ``kp_*`` and ``pck`` fields; without ``threshold``, also
        ``suggested_threshold`` and ``suggested_thresholds`` (``curves.suggestions``); and the ``confusion``
        matrix of objects at the suggested threshold (``curves.ConfusionAccumulator``).
    """
    task, classes = spec["task"], spec["classes"]
    evaluation = DetectionEvaluation(len(classes), task, spec.get("keypoint_sigmas"))
    model.eval()
    kept = get_score_thresh(model)
    if kept is None:  # not a torchvision detector (a stand-in): nothing to lower
        result, confusion = _evaluate_batches(model, loader, task, evaluation, classes, device, torch)
    else:
        set_score_thresh(model, EVAL_SCORE_THRESH)
        try:
            result, confusion = _evaluate_batches(model, loader, task, evaluation, classes, device, torch)
        finally:
            set_score_thresh(model, kept)
    if threshold is None:
        result.update(curves.suggestions(result["curves"]))
    result["confusion"] = confusion.report(classes, result.get("suggested_threshold", threshold))
    if keep_hits:
        result["image_hits"] = evaluation.image_hits(classes)
    if evaluations is not None:
        evaluations.append(evaluation)
    return result


def _evaluate_batches(
    model: Any,
    loader: Any,
    task: str,
    evaluation: DetectionEvaluation,
    classes: list[str],
    device: str,
    torch: Any,
) -> tuple[dict[str, Any], Any]:
    """The metrics of :func:`evaluate`, computed over the loader with the model as it is.

    Args:
        model: The detection model, in eval mode.
        loader: Data loader of ``(images, targets)`` batches.
        task: ``detection``, ``instance`` or ``keypoints``.
        evaluation: an empty evaluator for the part (it holds the keypoint tolerances).
        classes: The project's class names.
        device: Torch device name.
        torch: The torch module.

    Returns:
        The dict of :func:`evaluate` without the suggestions and the matrix, and the images of the part as a
        ``curves.ConfusionAccumulator`` (the matrix needs the suggested threshold, known only at the end).
    """
    correct = total = 0
    with torch.no_grad():
        for images, targets in loader:
            outputs = model([i.to(device) for i in images])
            for image, out, tgt in zip(images, outputs, targets, strict=True):
                pred = {
                    "boxes": out["boxes"].cpu().numpy(),
                    "scores": out["scores"].cpu().numpy(),
                    "labels": out["labels"].cpu().numpy() - 1,
                }
                gt = {k: v.numpy() for k, v in tgt.items()}
                gt["labels"] = gt["labels"] - 1
                if task == "instance":
                    pred["masks"] = (out["masks"][:, 0] > 0.5).cpu().numpy()
                if task == "keypoints":
                    pred["keypoints"] = out["keypoints"].cpu().numpy()
                    hit, seen = pck_counts(pred, gt)
                    correct, total = correct + hit, total + seen
                content = tgt.get("content_size")
                size = tuple(int(v) for v in content) if content is not None else image.shape[:0:-1]
                evaluation.add(pred, gt, (int(size[0]), int(size[1])))
    result = evaluation.result(classes)
    if task == "keypoints":
        result["pck"] = correct / total if total else 0.0
    return result, evaluation.confusion


def epoch_scores(result: dict[str, Any]) -> dict[str, float]:
    """Metrics of an evaluation as the ``val_*`` fields of an ``epoch`` event.

    Args:
        result: The dict returned by ``evaluate``.

    Returns:
        The ``val_`` prefixed scores.
    """
    fields = {"val_map50": result["map50"], "val_map50_95": result["map50_95"]}
    for key in ("mask_map50", "mask_map50_95", "kp_map50", "kp_map50_95", "pck"):
        if key in result:
            fields[f"val_{key}"] = result[key]
    return fields
