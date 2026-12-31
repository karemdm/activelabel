"""The scores of the YOLO worker: Ultralytics' metrics, and a part scored by ActiveLabel's own metrics."""

from __future__ import annotations

from typing import Any

import numpy as np
from PIL import Image, ImageOps

try:
    from activelabel.training.workers import classification_eval as scoring
    from activelabel.training.workers import curves
    from activelabel.training.workers.coco_metrics import DetectionEvaluation
    from activelabel.training.workers.common import fill_rings
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import classification_eval as scoring  # type: ignore[no-redef]
    import curves  # type: ignore[no-redef]
    from coco_metrics import DetectionEvaluation  # type: ignore[no-redef]
    from common import fill_rings  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]

try:
    from activelabel.training.workers.yolo_data import move_object
    from activelabel.training.workers.yolo_lines import clip_unit, label_lines, object_extent
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from yolo_data import move_object  # type: ignore[no-redef]
    from yolo_lines import clip_unit, label_lines, object_extent  # type: ignore[no-redef]

Scores = dict[str, Any]


EVAL_CONF = 0.0  # every detection counts for the AP, as in the detection worker


MAX_DETECTIONS = 100  # detections per image, COCO's limit


def device_arg(device: str) -> str:
    """The Ultralytics ``device`` of a torch device name.

    Args:
        device: ``cpu``, ``mps``, ``cuda`` or ``cuda:N`` (see ``options.pick_device``).

    Returns:
        ``cpu``, ``mps`` or the GPU index (``"0"``).
    """
    if device.startswith("cuda"):
        return device.partition(":")[2] or "0"
    return device


def per_class_scores(metric: Any, classes: list[str], support: Any = None) -> dict[str, dict[str, float]]:
    """Per-class AP of an Ultralytics ``Metric`` as ``{name: {"ap50", "ap50_95", "support"}}``.

    Args:
        metric: an Ultralytics ``Metric`` (``ap_class_index``, ``ap50`` and ``ap``).
        classes: class names, in index order.
        support: instances per class (``nt_per_class``), or ``None``.

    Returns:
        The classes that had ground truth.
    """
    out: dict[str, dict[str, float]] = {}
    ap50, ap = list(metric.ap50), list(metric.ap)
    for k, index in enumerate(list(metric.ap_class_index)):
        index = int(index)
        if index >= len(classes):
            continue
        count = int(support[index]) if support is not None and index < len(support) else 0
        out[classes[index]] = {"ap50": float(ap50[k]), "ap50_95": float(ap[k]), "support": count}
    return out


def curve_report(metric: Any, classes: list[str], support: Any, match: str) -> dict[str, Any] | None:
    """Precision x recall and F1 x confidence curves of an Ultralytics ``Metric``, on the curves' grid.

    Ultralytics computes them on 1000 confidences (``px``) for the classes with ground truth, at IoU 0.5,
    with the same conventions as ``curves.class_curve``; they are sampled again on ``curves.CONFIDENCE``.

    Args:
        metric: an Ultralytics ``Metric`` (``px``, ``p_curve``, ``r_curve``, ``f1_curve`` and
            ``ap_class_index``).
        classes: class names, in index order.
        support: instances per class (``nt_per_class``), or ``None``.
        match: what the IoU compares: ``box`` or ``mask``.

    Returns:
        The ``curves`` entry of ``results.json``, or ``None`` when Ultralytics gave no curves.
    """
    confidence = getattr(metric, "px", None)
    if confidence is None or not len(confidence):
        return None
    out: dict[str, dict[str, Any]] = {}
    for k, index in enumerate(list(metric.ap_class_index)):
        index = int(index)
        if index >= len(classes):
            continue
        count = int(support[index]) if support is not None and index < len(support) else 0
        out[classes[index]] = {
            "precision": curves.resample(confidence, metric.p_curve[k]),
            "recall": curves.resample(confidence, metric.r_curve[k]),
            "f1": curves.resample(confidence, metric.f1_curve[k]),
            "support": count,
        }
    return curves.curves_report(out, match)


def classification_scores(matrix: Any, classes: list[str]) -> Scores:
    """The scores of the classification worker from Ultralytics' confusion matrix.

    Args:
        matrix: Ultralytics' ``matrix[predicted][true]`` counts (any array of ``len(classes)`` rows).
        classes: class names, in index order.

    Returns:
        ``accuracy``, ``macro_f1``, ``per_class``, ``confusion_matrix`` (``[true][predicted]``), ``images``.
    """
    n = len(classes)
    rows = [[int(round(float(matrix[p][t]))) for p in range(n)] for t in range(n)]
    return {
        "accuracy": scoring.accuracy(rows),
        "macro_f1": scoring.macro_f1(rows),
        "per_class": scoring.per_class(rows, classes),
        "confusion_matrix": rows,
        "images": sum(sum(r) for r in rows),
    }


def scores_of(
    metrics: Any, classes: list[str], task: str, matrix: Any = None, suggest: bool = True
) -> Scores:
    """The scores of an Ultralytics metrics object, in the shape the other workers report.

    Args:
        metrics: ``DetMetrics``, ``SegmentMetrics``, ``PoseMetrics`` (``box``, ``seg`` or ``pose``) or
            ``ClassifyMetrics``.
        classes: class names, in index order.
        task: ``detection``, ``instance``, ``keypoints`` or ``classification``.
        matrix: the validator's ``ConfusionMatrix`` (classification; its ``matrix`` is read).
        suggest: add the suggested thresholds of the curves (the validation part; not the test part).

    Returns:
        ``map50``, ``map50_95`` and ``per_class`` of the boxes, plus ``mask_map50``, ``mask_map50_95``
        (instance) or ``kp_map50``, ``kp_map50_95`` (keypoints) and the ``curves`` (:func:`curve_report`)
        with, when ``suggest``, ``suggested_threshold`` and ``suggested_thresholds`` when Ultralytics gives
        them; for classification those of :func:`classification_scores`.

    Raises:
        ValueError: a classification without a confusion matrix.
    """
    if task == "classification":
        found = matrix if matrix is not None else getattr(metrics, "confusion_matrix", None)
        if found is None:
            raise ValueError("Ultralytics gave no confusion matrix for this classification.")
        return classification_scores(getattr(found, "matrix", found), classes)
    box, support = metrics.box, getattr(metrics, "nt_per_class", None)
    scores: Scores = {
        "map50": float(box.map50),
        "map50_95": float(box.map),
        "per_class": per_class_scores(box, classes, support),
    }
    extra = {"instance": ("mask", "seg"), "keypoints": ("kp", "pose")}.get(task)
    if extra is not None:
        part = getattr(metrics, extra[1])
        scores[f"{extra[0]}_map50"] = float(part.map50)
        scores[f"{extra[0]}_map50_95"] = float(part.map)
    # the curves follow the objects the task draws, as in the detection worker: masks for instances
    drawn, match = (metrics.seg, "mask") if task == "instance" else (box, "box")
    found = curve_report(drawn, classes, support, match)
    if found is not None:
        scores["curves"] = found
        if suggest:
            scores.update(curves.suggestions(found))
    return scores


def score_numbers(scores: Scores) -> dict[str, float]:
    """The metrics among scores.

    Args:
        scores: the dict of :func:`scores_of`.

    Returns:
        The numbers (not ``per_class``, ``curves``, a confusion matrix or the suggested threshold).
    """
    return {
        k: v
        for k, v in scores.items()
        if isinstance(v, int | float) and not isinstance(v, bool) and k != "suggested_threshold"
    }


def epoch_scores(scores: Scores) -> dict[str, float]:
    """The ``val_*`` fields of an ``epoch`` event.

    Args:
        scores: the dict of :func:`scores_of`.

    Returns:
        The numbers of :func:`score_numbers`, prefixed with ``val_``.
    """
    return {f"val_{k}": v for k, v in score_numbers(scores).items()}


def part_photo(item: dict[str, Any], size: int, policy: str) -> tuple[Image.Image, list[dict[str, Any]]]:
    """The photo of a part as the model sees it, and its objects relative to that photo.

    ``letterbox`` keeps the photo (Ultralytics fits it itself and gives the detections back in its frame);
    ``stretch`` and ``center_crop`` fit it to the square input, as :func:`prepare_dataset` does.

    Args:
        item: spec item (``path``, ``objects``).
        size: side of the square input.
        policy: the resize policy.

    Returns:
        The RGB photo and the objects (moved with the photo when it is fitted).
    """
    objects = item.get("objects") or []
    with Image.open(item["path"]) as opened:
        photo = ImageOps.exif_transpose(opened).convert("RGB")
    if policy == "letterbox":
        return photo, objects
    layout = fitting.fit_layout(photo.width, photo.height, size, policy)
    return fitting.fit_image(photo, size, policy), [move_object(o, layout, size) for o in objects]


def ground_truth(
    objects: list[dict[str, Any]], task: str, num_keypoints: int, width: int, height: int
) -> dict[str, Any]:
    """The objects of a photo as the evaluator takes them: those the label files hold, in pixels.

    Args:
        objects: spec objects relative to the photo.
        task: ``detection``, ``instance`` or ``keypoints``.
        num_keypoints: points per object (pose).
        width: photo width in pixels.
        height: photo height in pixels.

    Returns:
        ``boxes`` (xyxy pixels), ``labels`` (0-based) and, by task, ``masks`` (``fill_rings`` of the
        polygons, ``(M, height, width)``) or ``keypoints`` (``(M, K, 3)`` pixels and visibility).
    """
    kept = [o for o in objects if label_lines([o], task, num_keypoints)]
    scale = np.array([width, height, width, height], dtype=np.float64)
    boxes = [[clip_unit(v) for v in object_extent(o) or []] for o in kept]
    gt: dict[str, Any] = {
        "boxes": np.array(boxes, dtype=np.float64).reshape(-1, 4) * scale,
        "labels": np.array([int(o["label"]) for o in kept], dtype=np.int64),
    }
    if task == "instance":
        masks = [fill_rings(o.get("polygons"), width, height, o.get("holes")) for o in kept]
        gt["masks"] = np.array(masks, dtype=bool).reshape(-1, height, width)
    if task == "keypoints":
        points = [
            [[p[0] * width, p[1] * height, p[2] if len(p) > 2 else 2] for p in o["keypoints"]] for o in kept
        ]
        gt["keypoints"] = np.array(points, dtype=np.float64).reshape(-1, num_keypoints, 3)
    return gt


def predictions(found: Any, task: str, num_keypoints: int, width: int, height: int) -> dict[str, Any]:
    """The detections of an Ultralytics ``Results`` as the evaluator takes them.

    Args:
        found: the ``Results`` of one photo (``boxes``, and ``masks`` or ``keypoints`` by task).
        task: ``detection``, ``instance`` or ``keypoints``.
        num_keypoints: points per object (pose).
        width: photo width in pixels.
        height: photo height in pixels.

    Returns:
        ``boxes`` (xyxy pixels), ``scores``, ``labels`` (0-based) and, by task, ``masks`` (``(N, height,
        width)``) or ``keypoints`` (``(N, K, 3)`` pixels).
    """
    boxes = found.boxes
    pred: dict[str, Any] = {
        "boxes": np.asarray(boxes.xyxy.cpu().numpy(), dtype=np.float64).reshape(-1, 4),
        "scores": np.asarray(boxes.conf.cpu().numpy(), dtype=np.float64).reshape(-1),
        "labels": np.asarray(boxes.cls.cpu().numpy()).astype(np.int64).reshape(-1),
    }
    if task == "instance":
        masks = found.masks
        data = masks.data.cpu().numpy() > 0.5 if masks is not None else np.zeros((0, height, width), bool)
        pred["masks"] = data.reshape(-1, height, width)
    if task == "keypoints":
        points = found.keypoints
        data = points.data.cpu().numpy() if points is not None else np.zeros((0, num_keypoints, 3))
        pred["keypoints"] = np.asarray(data, dtype=np.float64).reshape(-1, num_keypoints, 3)
    return pred


def evaluate_part(
    model: Any,
    items: list[dict[str, Any]],
    spec: dict[str, Any],
    device: str,
    threshold: float | None,
    keep_hits: bool = False,
    evaluations: list[Any] | None = None,
) -> Scores:
    """Score a detection, instance or pose model on a part with the detection worker's COCO evaluation.

    Ultralytics' own validation matches and interpolates its own way and keeps 300 detections per image,
    so its mAP is not comparable with the other workers'. Here each photo is predicted with confidence 0
    and at most 100 detections, and ``coco_metrics.DetectionEvaluation`` gives the numbers.

    Args:
        model: the ``YOLO`` model of the best weights.
        items: the spec items of the part.
        spec: the job spec (``task``, ``classes``, ``num_keypoints``, ``keypoint_sigmas``, ``params``).
        device: the device the run picked.
        threshold: the confidence suggested by the validation part when this is another part (the test);
            ``None`` for the validation part, which suggests its own.
        keep_hits: also give the detections and objects of each photo (``image_hits``), for the interval of
            the test mAP (#964).
        evaluations: when given, the evaluation of the part is appended to it: the worker reads the
            intervals of the validation part from it (#4235).

    Returns:
        The scores of ``DetectionEvaluation.result``, with ``suggested_threshold`` and
        ``suggested_thresholds`` (validation part) and the ``confusion`` matrix at the suggested threshold.
    """
    task, classes = spec["task"], spec["classes"]
    points = int(spec.get("num_keypoints") or 0)
    size, policy = int(spec["params"]["image_size"]), str(spec["params"]["resize"])
    evaluation = DetectionEvaluation(len(classes), task, spec.get("keypoint_sigmas"))
    for item in items:
        photo, objects = part_photo(item, size, policy)
        width, height = photo.size
        found = model.predict(
            np.ascontiguousarray(np.asarray(photo)[:, :, ::-1]),  # Ultralytics reads arrays as BGR
            imgsz=size,
            conf=EVAL_CONF,
            max_det=MAX_DETECTIONS,
            retina_masks=True,
            device=device_arg(device),
            verbose=False,
        )[0]
        pred = predictions(found, task, points, width, height)
        evaluation.add(pred, ground_truth(objects, task, points, width, height), (width, height))
    result: Scores = evaluation.result(classes)
    if threshold is None:
        result.update(curves.suggestions(result["curves"]))
    result["confusion"] = evaluation.confusion.report(classes, result.get("suggested_threshold", threshold))
    if keep_hits:
        result["image_hits"] = evaluation.image_hits(classes)
    if evaluations is not None:
        evaluations.append(evaluation)
    return result
