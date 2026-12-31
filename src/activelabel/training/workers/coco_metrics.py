"""COCO-style detection metrics shared by the training workers: IoU of boxes and masks, OKS and AP.

The torchvision/transformers worker (``detection.py``) and the YOLO worker (``yolo.py``) give their detections
to the same :class:`APAccumulator`, so their mAP comes from one implementation (validated against pycocotools,
docs/TRAINING.md "Metrics"). Standalone like the workers, with numpy and the sibling ``curves.py`` only, so it
runs in the training environment (which has no ActiveLabel).
"""

from __future__ import annotations

from typing import Any

import numpy as np

try:
    from activelabel.training.workers import curves
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import curves  # type: ignore[no-redef]

IOU_THRESHOLDS = np.round(np.arange(0.5, 0.951, 0.05), 2)
DEFAULT_KEYPOINT_SIGMA = 0.07  # keypoints.DEFAULT_SIGMA: the tolerance of a point without its own (#878)
# the object sizes of the AP by size (#886): the area of the box relative to the image, in
# [low, high); the same buckets as curation.distributions.AREA_BUCKETS (the box sizes chart)
AREA_RANGES = (
    ("tiny", 0.0, 0.01),
    ("small", 0.01, 0.05),
    ("medium", 0.05, 0.25),
    ("large", 0.25, float("inf")),
)
KEYPOINT_AREA_FACTOR = 0.53  # OKS scale s**2 = 0.53 x box area, COCO's ratio of a person's mask to its box
RECALL_POINTS = np.linspace(0.0, 1.0, 101)
Array = Any


def box_iou(a: Array, b: Array) -> Array:
    """``(len(a), len(b))`` IoU of xyxy boxes.

    Args:
        a: Boxes ``[x1, y1, x2, y2]``.
        b: Boxes ``[x1, y1, x2, y2]``.

    Returns:
        The IoU matrix.
    """
    a = np.asarray(a, dtype=np.float64).reshape(-1, 4)
    b = np.asarray(b, dtype=np.float64).reshape(-1, 4)
    if not len(a) or not len(b):
        return np.zeros((len(a), len(b)))
    top_left = np.maximum(a[:, None, :2], b[None, :, :2])
    bottom_right = np.minimum(a[:, None, 2:], b[None, :, 2:])
    side = np.clip(bottom_right - top_left, 0.0, None)
    inter = side[..., 0] * side[..., 1]
    area_a = (a[:, 2] - a[:, 0]) * (a[:, 3] - a[:, 1])
    area_b = (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
    union = area_a[:, None] + area_b[None, :] - inter
    return np.where(union > 0, inter / np.maximum(union, 1e-12), 0.0)


def mask_iou(a: Array, b: Array) -> Array:
    """``(len(a), len(b))`` IoU of masks of shape (N, H, W) (any value above 0 counts as inside).

    Args:
        a: Masks of shape (N, H, W).
        b: Masks of shape (M, H, W), same H and W as ``a``.

    Returns:
        The IoU matrix.
    """
    if not len(a) or not len(b):  # before reshaping: an empty (0, H, W) array cannot take -1
        return np.zeros((len(a), len(b)))
    fa = (np.asarray(a) > 0).reshape(len(a), -1).astype(np.float32)
    fb = (np.asarray(b) > 0).reshape(len(b), -1).astype(np.float32)
    inter = fa @ fb.T
    union = fa.sum(1)[:, None] + fb.sum(1)[None, :] - inter
    return np.where(union > 0, inter / np.maximum(union, 1e-12), 0.0)


def best_overlaps(ious: Array, pred_labels: Array, gt_labels: Array) -> Array:
    """The best overlap of each true object with a prediction of its class, whatever the threshold.

    Unlike the AP it moves while no prediction reaches the match threshold, so it tells two epochs apart
    when the AP is the same (the CL's ``mean_best_overlap``, #4239).

    Args:
        ious: ``(predictions, true objects)`` IoU matrix (of boxes or masks).
        pred_labels: the class of each prediction.
        gt_labels: the class of each true object.

    Returns:
        One value per true object: its highest IoU with a prediction of the same class, 0 when none.
    """
    pred_labels, gt_labels = np.asarray(pred_labels).reshape(-1), np.asarray(gt_labels).reshape(-1)
    ious = np.asarray(ious, dtype=np.float64).reshape(len(pred_labels), len(gt_labels))
    same = pred_labels[:, None] == gt_labels[None, :]
    if not len(pred_labels):
        return np.zeros(len(gt_labels))
    return np.where(same, ious, 0.0).max(axis=0)


def average_precision(scores: Array, hits: Array, n_gt: int) -> float:
    """COCO-style AP (101 recall points, precision made monotonic) of detections of one class.

    Args:
        scores: confidence of every detection.
        hits: whether each detection matched an object (true positive).
        n_gt: objects of the class in the ground truth.

    Returns:
        The AP, 0..1 (0.0 without ground truth or detections).
    """
    if n_gt == 0 or len(scores) == 0:
        return 0.0
    order = np.argsort(-np.asarray(scores), kind="stable")
    tp = np.asarray(hits, dtype=bool)[order]
    ctp, cfp = np.cumsum(tp), np.cumsum(~tp)
    recall = ctp / n_gt
    precision = ctp / (ctp + cfp)
    precision = np.maximum.accumulate(precision[::-1])[::-1]
    index = np.searchsorted(recall, RECALL_POINTS, side="left")
    found = index < len(precision)
    sampled = np.zeros(len(RECALL_POINTS))
    sampled[found] = precision[index[found]]
    return float(sampled.mean())


class APAccumulator:
    """Collects detections image by image and computes per-class AP (COCO protocol).

    AP is averaged over IoU thresholds .50:.05:.95 (``ap50_95``) and also reported at .50 (``ap50``);
    the mean is taken over the classes that have ground truth. Ground-truth objects marked as ignored
    (as COCO does for a pose without labeled points) are not counted, and a detection that only
    matches an ignored object is dropped (neither a true nor a false positive); so is a detection marked
    as ignored that matches nothing (COCO's ``areaRng``: one outside the size being measured).
    """

    def __init__(self, n_classes: int, thresholds: Array = IOU_THRESHOLDS) -> None:
        """Start empty.

        Args:
            n_classes: Number of classes (0-based indices below it are counted).
            thresholds: IoU thresholds to average over; 0.5 must be one of them (it gives ``ap50``).

        Raises:
            ValueError: 0.5 is not among the thresholds (``ap50`` would silently be another IoU).
        """
        self.n_classes = n_classes
        self.thresholds = [float(t) for t in thresholds]
        if 0.5 not in self.thresholds:
            raise ValueError("The IoU thresholds must include 0.5 (it gives ap50).")
        # per class, one record per image with detections: (image, scores, ious, ignored objects, loose)
        self._records: list[list[tuple[int, Array, Array, Array, Array]]] = [[] for _ in range(n_classes)]
        self._n_gt = [0] * n_classes
        self._image_gt: list[dict[int, int]] = []  # objects that count, per image and class (#964)

    def add(
        self,
        scores: Array,
        labels: Array,
        gt_labels: Array,
        ious: Array,
        ignore: Array = None,
        ignore_unmatched: Array = None,
    ) -> None:
        """Add one image.

        Args:
            scores: Confidence of each detection.
            labels: 0-based class of each detection.
            gt_labels: 0-based class of each ground-truth object.
            ious: ``(detections, ground truth)`` IoU matrix (of boxes, masks or keypoints).
            ignore: Per ground-truth object, True when it must be ignored (None = none is).
            ignore_unmatched: Per detection, True when it is dropped if it matches no object (None = none is).
        """
        scores, labels, gt_labels = np.asarray(scores), np.asarray(labels), np.asarray(gt_labels)
        ious = np.asarray(ious).reshape(len(labels), len(gt_labels))
        ignored = np.zeros(len(gt_labels), dtype=bool) if ignore is None else np.asarray(ignore, dtype=bool)
        loose = (
            np.zeros(len(labels), dtype=bool)
            if ignore_unmatched is None
            else np.asarray(ignore_unmatched, dtype=bool)
        )
        image = len(self._image_gt)
        self._image_gt.append({})
        for c in {int(x) for x in labels} | {int(x) for x in gt_labels}:
            if not 0 <= c < self.n_classes:
                continue
            pred, truth = np.where(labels == c)[0], np.where(gt_labels == c)[0]
            counted = int((~ignored[truth]).sum())
            self._n_gt[c] += counted
            if counted:
                self._image_gt[image][c] = counted
            if len(pred):
                self._records[c].append(
                    (image, scores[pred], ious[np.ix_(pred, truth)], ignored[truth], loose[pred])
                )

    def _hits(self, c: int, threshold: float) -> tuple[Array, Array]:
        """Scores and true-positive flags of class ``c`` at an IoU ``threshold`` (greedy matching).

        Args:
            c: 0-based class index.
            threshold: Lowest IoU for a detection to match a ground-truth object.

        Returns:
            ``(scores, hits)`` of the class's detections, each image's detections sorted by score;
            detections that only match an ignored object, or match nothing and are marked to be ignored
            then, are left out.
        """
        matched = self._matched(c, threshold)
        if not matched:
            return np.zeros(0), np.zeros(0, dtype=bool)
        return np.concatenate([m[1] for m in matched]), np.concatenate([m[2] for m in matched])

    def _matched(self, c: int, threshold: float) -> list[tuple[int, Array, Array]]:
        """The kept detections of class ``c`` at an IoU ``threshold``, image by image (see ``_hits``).

        Args:
            c: 0-based class index.
            threshold: Lowest IoU for a detection to match a ground-truth object.

        Returns:
            ``(image, scores, hits)`` of each image with detections of the class.
        """
        out: list[tuple[int, Array, Array]] = []
        for image, scores, ious, ignored, loose in self._records[c]:
            order = np.argsort(-scores, kind="stable")
            used = np.zeros(ious.shape[1], dtype=bool)
            hits = np.zeros(len(scores), dtype=bool)
            keep = ~loose[order]  # kept only when it matches an object that counts
            for rank, i in enumerate(order):
                for pool in (~ignored, ignored):  # objects that count first, as in COCO
                    candidates = np.where(used | ~pool, -1.0, ious[i])
                    j = int(np.argmax(candidates)) if len(candidates) else -1
                    if j >= 0 and candidates[j] >= threshold:
                        used[j] = True
                        hits[rank], keep[rank] = not ignored[j], not ignored[j]
                        break
            out.append((image, scores[order][keep], hits[keep]))
        return out

    def image_hits(self, threshold: float = 0.5) -> dict[int, dict[str, list[Any]]]:
        """The detections and objects of each image at an IoU threshold, for the bootstrap of the mAP (#964).

        Args:
            threshold: Lowest IoU for a detection to match a ground-truth object.

        Returns:
            Per class with objects, ``{"gt": objects of each image, "image", "scores", "hits": of each kept
            detection}`` (plain lists, ready for JSON).
        """
        out: dict[int, dict[str, list[Any]]] = {}
        for c in range(self.n_classes):
            if self._n_gt[c] == 0:
                continue
            matched = self._matched(c, threshold)
            out[c] = {
                "gt": [counts.get(c, 0) for counts in self._image_gt],
                "image": [image for image, scores, _ in matched for _ in range(len(scores))],
                "scores": [float(v) for _, scores, _ in matched for v in scores],
                "hits": [bool(v) for _, _, hits in matched for v in hits],
            }
        return out

    @property
    def images(self) -> int:
        """Number of images added.

        Returns:
            How many images were added.
        """
        return len(self._image_gt)

    def summary(self, names: list[str]) -> dict[str, Any]:
        """``{"map50", "map50_95", "per_class": {name: {"ap50", "ap50_95", "support"}}}``.

        Args:
            names: Class names, in the order of the class indices.

        Returns:
            The mean AP over the classes that have ground truth, and the AP of each of them.
        """
        per_class: dict[str, dict[str, float]] = {}
        for c, name in enumerate(names[: self.n_classes]):
            if self._n_gt[c] == 0:
                continue
            aps = [average_precision(*self._hits(c, t), self._n_gt[c]) for t in self.thresholds]
            at50 = aps[self.thresholds.index(0.5)]
            per_class[name] = {"ap50": at50, "ap50_95": float(np.mean(aps)), "support": self._n_gt[c]}
        values = list(per_class.values())
        return {
            "map50": float(np.mean([v["ap50"] for v in values])) if values else 0.0,
            "map50_95": float(np.mean([v["ap50_95"] for v in values])) if values else 0.0,
            "per_class": per_class,
        }

    def curve_report(self, names: list[str], match: str) -> dict[str, Any]:
        """Precision x recall and F1 x confidence curves of each class with ground truth (IoU 0.5).

        Args:
            names: Class names, in the order of the class indices.
            match: What the IoU of this accumulator compares: ``box`` or ``mask``.

        Returns:
            The ``curves`` entry of ``results.json`` (see ``curves.curves_report``).
        """
        classes: dict[str, dict[str, Any]] = {}
        for c, name in enumerate(names[: self.n_classes]):
            if self._n_gt[c] == 0:
                continue
            scores, hits = self._hits(c, curves.CURVE_IOU)
            classes[name] = {**curves.class_curve(scores, hits, self._n_gt[c]), "support": self._n_gt[c]}
        return curves.curves_report(classes, match)


def oks_matrix(pred: Array, gt: Array, areas: Array, boxes: Array = None, sigmas: Array = None) -> Array:
    """``(detections, ground truth)`` object keypoint similarity (OKS), as in COCO.

    ``pred`` and ``gt`` are ``(N, K, 3)`` absolute ``[x, y, visibility]``; ``areas`` is the scale
    ``s**2`` of each ground-truth object (:class:`DetectionEvaluation` gives ``0.53 x`` its box area). Point
    ``k`` has the tolerance ``sigmas[k]`` (the default, :data:`DEFAULT_KEYPOINT_SIGMA` for every point, does
    not depend on the number of points, #878); only the ground truth's labeled points count. An object
    without labeled points has OKS 0, or, with ``boxes``, COCO's value: every predicted point is measured to
    the object's box enlarged to three times its size (0 inside it), so a detection on such an object can
    match it and be ignored with it.

    Args:
        pred: Predicted keypoints, ``(N, K, 3)``.
        gt: Ground-truth keypoints, ``(M, K, 3)``.
        areas: Scale ``s**2`` of each ground-truth object.
        boxes: ``(M, 4)`` xyxy boxes of the ground truth (None = no fallback for objects without points).
        sigmas: ``K`` tolerances, one per point (None: :data:`DEFAULT_KEYPOINT_SIGMA` for each).

    Returns:
        The ``(N, M)`` OKS matrix.
    """
    pred, gt = np.asarray(pred, dtype=np.float64), np.asarray(gt, dtype=np.float64)
    if not len(pred) or not len(gt):
        return np.zeros((len(pred), len(gt)))
    visible = gt[..., 2] > 0
    count = gt.shape[1]
    tolerance = np.full(count, DEFAULT_KEYPOINT_SIGMA) if sigmas is None else np.asarray(sigmas, np.float64)
    variance = (2.0 * tolerance.reshape(count)) ** 2  # (K,)
    squared = ((pred[:, None, :, :2] - gt[None, :, :, :2]) ** 2).sum(-1)  # (D, G, K)
    area = np.asarray(areas, dtype=np.float64).reshape(-1)
    scale = 2.0 * variance[None, :] * (area[:, None] + np.spacing(1))  # (G, K)
    similarity = np.exp(-squared / scale[None])
    counts = visible.sum(1)
    total = (similarity * visible[None]).sum(-1)
    out = np.where(counts > 0, total / np.maximum(counts, 1), 0.0)
    if boxes is not None and not counts.all():
        box = np.asarray(boxes, dtype=np.float64).reshape(-1, 4)
        size = box[:, 2:] - box[:, :2]
        low, high = box[:, :2] - size, box[:, 2:] + size  # COCO: x - w .. x + 2w
        points = pred[:, None, :, :2]  # (D, 1, K, 2)
        outside = np.maximum(0.0, low[None, :, None] - points) + np.maximum(0.0, points - high[None, :, None])
        fallback = np.exp(-(outside**2).sum(-1) / scale[None]).mean(-1)
        out = np.where(counts > 0, out, fallback)
    return out


def oks_convention(sigmas: list[float] | None, points: int) -> dict[str, Any]:
    """How the keypoint mAP of a run was measured, for its ``results.json`` (#878).

    Args:
        sigmas: the tolerance of each point the run was given (None: the default for every point).
        points: how many points each object has.

    Returns:
        ``{"sigmas", "area_factor"}``: the tolerance of each point and the factor of the box area that is the
        scale ``s**2``. Results without it were measured with ``sigma = 1 / K`` and the whole box area.
    """
    used = [float(s) for s in sigmas] if sigmas is not None else [DEFAULT_KEYPOINT_SIGMA] * points
    return {"sigmas": used, "area_factor": KEYPOINT_AREA_FACTOR}


class DetectionEvaluation:
    """The mAP, curves and confusion matrix of one part, from the detections and objects of each image.

    The torchvision/transformers worker and the YOLO worker give their predictions here, so their numbers
    come from the same matching and the same AP: box AP always, mask AP for instances (``task`` ``instance``)
    and OKS AP for keypoints (a pose without labeled points is ignored, as COCO does). The curves follow the
    objects the task draws (masks for instances, boxes otherwise) and so does the confusion matrix.

    Attributes:
        confusion: the images of the part as a ``curves.ConfusionAccumulator`` (its matrix needs the suggested
            threshold, known only at the end).
    """

    def __init__(self, n_classes: int, task: str, sigmas: list[float] | None = None) -> None:
        """Start empty.

        Args:
            n_classes: number of classes (0-based indices below it are counted).
            task: ``detection``, ``instance`` or ``keypoints``.
            sigmas: the OKS tolerance of each point (keypoints; None: the default for every point).
        """
        self.sigmas = sigmas
        self._sizes = {name: APAccumulator(n_classes) for name, _, _ in AREA_RANGES}
        self._objects = dict.fromkeys(self._sizes, 0)
        self.confusion = curves.ConfusionAccumulator(n_classes)
        self._boxes = APAccumulator(n_classes)
        self._masks = APAccumulator(n_classes) if task == "instance" else None
        self._points = APAccumulator(n_classes) if task == "keypoints" else None
        # the sum of the best overlap of every true object and their count: boxes, and masks for instances
        self._overlaps = {"boxes": [0.0, 0], **({"masks": [0.0, 0]} if task == "instance" else {})}

    def add(self, pred: dict[str, Array], gt: dict[str, Array], size: tuple[int, int] | None = None) -> None:
        """Add one image.

        Args:
            pred: the detections: ``boxes`` (xyxy pixels), ``scores``, ``labels`` (0-based) and, by task,
                ``masks`` (``(N, H, W)``, above 0 inside) or ``keypoints`` (``(N, K, 3)`` pixels).
            gt: the objects: ``boxes``, ``labels`` (0-based) and, by task, ``masks`` or ``keypoints``
                (``(M, K, 3)``, visibility 0 for a point not labeled).
            size: ``(width, height)`` of the image, for the box AP by object size (None: not counted there).
        """
        ious = box_iou(pred["boxes"], gt["boxes"])
        self._boxes.add(pred["scores"], pred["labels"], gt["labels"], ious)
        self._add_overlaps("boxes", ious, pred["labels"], gt["labels"])
        if size is not None:
            self._add_sizes(pred, gt, ious, size)
        if self._masks is not None:
            ious = mask_iou(pred["masks"], gt["masks"])
            self._masks.add(pred["scores"], pred["labels"], gt["labels"], ious)
            self._add_overlaps("masks", ious, pred["labels"], gt["labels"])
        # the matrix pairs as the curves do: by mask IoU for instances, by box IoU otherwise
        self.confusion.add(pred["scores"], pred["labels"], gt["labels"], ious)
        if self._points is not None:
            boxes = np.asarray(gt["boxes"], dtype=np.float64).reshape(-1, 4)
            areas = KEYPOINT_AREA_FACTOR * (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
            oks = oks_matrix(pred["keypoints"], gt["keypoints"], areas, boxes, self.sigmas)
            # COCO ignores poses without labeled points
            unlabelled = ~(np.asarray(gt["keypoints"])[..., 2] > 0).any(1)
            self._points.add(pred["scores"], pred["labels"], gt["labels"], oks, unlabelled)

    def _add_overlaps(self, kind: str, ious: Array, pred_labels: Array, gt_labels: Array) -> None:
        """Count the best overlap of each true object of an image (:func:`best_overlaps`).

        Args:
            kind: ``boxes`` or ``masks``.
            ious: their ``(predictions, true objects)`` IoU matrix.
            pred_labels: the class of each prediction.
            gt_labels: the class of each true object.
        """
        best = best_overlaps(ious, pred_labels, gt_labels)
        total = self._overlaps[kind]
        total[0] += float(best.sum())
        total[1] += len(best)

    def mean_iou(self, kind: str = "boxes") -> float | None:
        """The mean over the true objects of their best IoU with a prediction of their class (#4239).

        It decides between two epochs whose selection metric is the same, as the CL's fine-tunings do.

        Args:
            kind: ``boxes``, or ``masks`` for instances.

        Returns:
            The mean (0 for a true object nothing overlaps); None without true objects or for a kind the
            task does not draw.
        """
        total, count = self._overlaps.get(kind, (0.0, 0))
        return total / count if count else None

    def _add_sizes(
        self, pred: dict[str, Array], gt: dict[str, Array], ious: Array, size: tuple[int, int]
    ) -> None:
        """Add one image to the box AP of each object size, as COCO's ``areaRng`` does.

        In each range the objects of another size are ignored, and so is a detection of another size that
        matches nothing; the size is the area of the box relative to the image.

        Args:
            pred: the detections (``boxes``, ``scores``, ``labels``).
            gt: the objects (``boxes``, ``labels``).
            ious: their box IoU.
            size: ``(width, height)`` of the image.
        """
        image = float(size[0]) * float(size[1]) or 1.0
        relative = {}
        for key, boxes in (("pred", pred["boxes"]), ("gt", gt["boxes"])):
            box = np.asarray(boxes, dtype=np.float64).reshape(-1, 4)
            relative[key] = (box[:, 2] - box[:, 0]) * (box[:, 3] - box[:, 1]) / image
        for name, low, high in AREA_RANGES:
            inside_gt = (relative["gt"] >= low) & (relative["gt"] < high)
            inside_pred = (relative["pred"] >= low) & (relative["pred"] < high)
            self._objects[name] += int(inside_gt.sum())
            self._sizes[name].add(
                pred["scores"], pred["labels"], gt["labels"], ious, ~inside_gt, ~inside_pred
            )

    def by_size(self, classes: list[str]) -> dict[str, dict[str, Any]]:
        """The box AP of each object size (#886).

        Args:
            classes: class names, in index order.

        Returns:
            ``{name: {"map50", "map50_95", "objects"}}`` for each range of :data:`AREA_RANGES`, the means over
            the classes with objects of that size; a size without objects has ``None`` for both (not 0).
        """
        out: dict[str, dict[str, Any]] = {}
        for name, accumulator in self._sizes.items():
            summary = accumulator.summary(classes)
            empty = not self._objects[name]
            out[name] = {
                "map50": None if empty else summary["map50"],
                "map50_95": None if empty else summary["map50_95"],
                "objects": self._objects[name],
            }
        return out

    def image_hits(self, classes: list[str]) -> dict[str, Any] | None:
        """The detections and objects of each image at IoU 0.5, for the interval of the test mAP (#964).

        Args:
            classes: class names, in index order.

        Returns:
            ``{"metric", "images", "classes": {name: see APAccumulator.image_hits}}``: the mask mAP50 for
            instances, the box mAP50 for detection; None for keypoints (no interval).
        """
        if self._points is not None:
            return None
        accumulator, metric = (
            (self._masks, "mask_map50") if self._masks is not None else (self._boxes, "map50")
        )
        per_class = accumulator.image_hits(0.5)
        return {
            "metric": metric,
            "images": accumulator.images,
            "classes": {classes[c]: entry for c, entry in per_class.items() if c < len(classes)},
        }

    def threshold_hits(self, classes: list[str]) -> list[dict[str, Any]]:
        """The detections and objects of each image at every IoU threshold (#4235).

        They give the intervals of the mAP50 and the mAP50-95 of the validation part.

        Args:
            classes: class names, in index order.

        Returns:
            One entry per kind of object scored: ``{"prefix", "images", "ious", "thresholds"}``
            (``thresholds``: per IoU, ``{name: see APAccumulator.image_hits}``); the boxes (prefix ``""``),
            then the masks (``mask_``) of instances or the points (``kp_``) of keypoints.
        """
        kinds = [("", self._boxes), ("mask_", self._masks), ("kp_", self._points)]
        return [
            {
                "prefix": prefix,
                "images": accumulator.images,
                "ious": accumulator.thresholds,
                "thresholds": [
                    {classes[c]: e for c, e in accumulator.image_hits(t).items() if c < len(classes)}
                    for t in accumulator.thresholds
                ],
            }
            for prefix, accumulator in kinds
            if accumulator is not None
        ]

    def result(self, classes: list[str]) -> dict[str, Any]:
        """The scores of the part.

        Args:
            classes: class names, in index order.

        Returns:
            ``map50``, ``map50_95``, ``per_class`` and ``curves`` (precision x recall and F1 x confidence of
            each class) plus ``mask_map50``, ``mask_map50_95`` and ``mask_per_class`` (instances) or
            ``kp_map50`` and ``kp_map50_95`` (keypoints), ``by_size`` (:meth:`by_size`) when the images
            gave their size, and ``images`` (the n of every number, #4235).
        """
        out: dict[str, Any] = {**self._boxes.summary(classes), "images": self._boxes.images}
        if any(self._objects.values()):
            out["by_size"] = self.by_size(classes)
        # the curves follow the objects the task draws: masks for instances, boxes otherwise
        drawn = self._masks.curve_report(classes, "mask") if self._masks is not None else None
        out["curves"] = drawn or self._boxes.curve_report(classes, "box")
        if self._masks is not None:
            masks = self._masks.summary(classes)
            out.update(
                mask_map50=masks["map50"], mask_map50_95=masks["map50_95"], mask_per_class=masks["per_class"]
            )
        if self._points is not None:
            points = self._points.summary(classes)
            out.update(kp_map50=points["map50"], kp_map50_95=points["map50_95"])
        return out
