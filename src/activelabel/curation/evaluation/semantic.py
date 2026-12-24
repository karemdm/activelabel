"""Evaluating a semantic segmentation model by its pixels (#1760): mIoU, Dice, pixel accuracy and the matrix.

A semantic model answers a class for every pixel; the worker sends, for each class it found, the mask of its
pixels (at most ``MAX_MASK_SIDE`` pixels on the longer side of the photo, the grid where the model's argmax is
made). Each image is compared on that grid: the ground truth is drawn there by the rule of the training
(:mod:`activelabel.datasets.pixel_stats`: a pixel belongs to an object when its center is inside, an object
without a polygon is its box, a later object paints over an earlier one) and the pixels are counted in a
confusion matrix (real class in rows, predicted in columns, the background first). The scores are those of
the training (``training/workers/segmentation_eval.py``): the IoU and Dice of each class, their mean over the
classes present in the truth or the prediction (the background is not in the means) and the pixel accuracy.

The matrix of an image is counted as its prediction arrives and only the sum and the image's mean IoU are
kept, so a large part costs little memory and no step waits for all of them. No FiftyOne evaluation runs:
comparing polygons object by object is slow and is not what a semantic model is measured by.
"""

from __future__ import annotations

from typing import Any

import numpy

from activelabel.datasets.pixel_stats import object_pixels
from activelabel.labels.model import Label
from activelabel.preannotate.run import decode_mask
from activelabel.training.workers import segmentation_eval
from activelabel.training.workers.tiles import mask_step

#: Name of the background in the rows and the matrix (the interface translates it).
BACKGROUND = segmentation_eval.BACKGROUND


def grid(width: int, height: int) -> tuple[int, int]:
    """The size of the masks the worker sends for an image (the grid the pixels are compared on).

    Args:
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        ``(width, height)`` of the grid: the photo reduced to at most ``MAX_MASK_SIDE`` on its longer side.
    """
    step = mask_step(width, height)
    return -(-width // step), -(-height // step)


def truth_map(objects: list[Label], classes: list[str], width: int, height: int) -> Any:
    """The class of each pixel of the ground truth (0 is the background), by the rule of the training.

    Args:
        objects: The image's objects, in drawing order (a later one paints over an earlier one).
        classes: The project's classes (class ``i`` is value ``i + 1``); other classes are skipped.
        width: Grid width.
        height: Grid height.

    Returns:
        A ``(height, width)`` integer array.
    """
    out = numpy.zeros((height, width), dtype=numpy.int32)
    for lb in objects:
        found = object_pixels(lb, width, height) if lb.label in classes else None
        if found is None:
            continue
        x0, y0, mask = found
        region = out[y0 : y0 + mask.shape[0], x0 : x0 + mask.shape[1]]
        region[mask[: region.shape[0], : region.shape[1]]] = classes.index(lb.label) + 1
    return out


def predicted_map(items: list[dict[str, Any]], classes: list[str], width: int, height: int) -> Any:
    """The class the model gave each pixel (0 is the background), from the masks of the worker.

    Args:
        items: The worker's labels of one image (``label`` and ``mask`` each; one without a mask is skipped).
        classes: The project's classes.
        width: Grid width.
        height: Grid height.

    Returns:
        A ``(height, width)`` integer array; a mask of another size is sampled to the grid.
    """
    out = numpy.zeros((height, width), dtype=numpy.int32)
    for item in items:
        if "mask" not in item or item.get("label") not in classes:
            continue
        mask = decode_mask(item["mask"])
        if mask.shape != (height, width):
            rows = numpy.arange(height) * mask.shape[0] // height
            cols = numpy.arange(width) * mask.shape[1] // width
            mask = mask[rows][:, cols]
        out[mask] = classes.index(item["label"]) + 1
    return out


def image_matrix(truth: Any, predicted: Any, size: int) -> Any:
    """The pixel confusion matrix of one image.

    Args:
        truth: The real class of each pixel.
        predicted: The predicted class of each pixel (same shape).
        size: Number of values (the background and the classes).

    Returns:
        A ``(size, size)`` integer array, ``[real][predicted]``.
    """
    pairs = truth.reshape(-1).astype(numpy.int64) * size + predicted.reshape(-1)
    return numpy.bincount(pairs, minlength=size * size).reshape(size, size)


class PixelScores:
    """The pixel counts of a semantic segmentation evaluation, image by image as the predictions arrive."""

    def __init__(
        self, classes: list[str], truth: dict[str, list[Label]], sizes: dict[str, tuple[int, int]]
    ) -> None:
        """Start counting.

        Args:
            classes: The project's classes, in order.
            truth: Image id to the objects a person drew.
            sizes: Image id to ``(width, height)`` of the photo.
        """
        self.classes = list(classes)
        self.matrix = numpy.zeros((len(classes) + 1, len(classes) + 1), dtype=numpy.int64)
        self.scores: dict[str, float] = {}
        self._truth = truth
        self._sizes = sizes

    def add(self, image_id: str, items: list[dict[str, Any]]) -> None:
        """Count the pixels of one image (an image without a known size is left out).

        Args:
            image_id: The image.
            items: The worker's labels for it.
        """
        size = self._sizes.get(image_id)
        if not size or min(size) <= 0:
            return
        width, height = grid(*size)
        truth = truth_map(self._truth.get(image_id, []), self.classes, width, height)
        matrix = image_matrix(truth, predicted_map(items, self.classes, width, height), len(self.classes) + 1)
        self.matrix += matrix
        present = any(matrix[i].sum() or matrix[:, i].sum() for i in range(1, len(matrix)))
        # an image where neither the truth nor the model has a class has nothing to get wrong
        self.scores[image_id] = round(segmentation_eval.miou(matrix.tolist()), 6) if present else 1.0


def class_rows(matrix: list[list[int]], classes: list[str]) -> list[dict[str, Any]]:
    """The IoU, Dice and pixels of the background and of each class present in the truth or the prediction.

    Args:
        matrix: The pixel confusion matrix (background first).
        classes: The project's classes.

    Returns:
        ``[{"class", "iou", "dice", "support", "predicted"}]``: the background first, then the classes by the
        most real pixels.
    """
    rows: list[dict[str, Any]] = []
    for index, name in enumerate([BACKGROUND, *classes]):
        iou, dice, support, predicted = segmentation_eval.class_scores(matrix, index)
        if index == 0 or support or predicted:
            rows.append(
                {
                    "class": name,
                    "iou": round(iou, 6),
                    "dice": round(dice, 6),
                    "support": int(support),
                    "predicted": int(predicted),
                }
            )
    return rows[:1] + sorted(rows[1:], key=lambda row: (-row["support"], -row["predicted"], row["class"]))


def confusion(matrix: Any, rows: list[dict[str, Any]], limit: int) -> dict[str, Any]:
    """The pixel matrix of the classes with the most pixels; the others summed in one row and column.

    Args:
        matrix: The pixel confusion matrix in the order of ``rows`` (the background first).
        rows: The rows of :func:`class_rows` (background first, then by pixels).
        limit: Classes shown with their own row and column.

    Returns:
        ``{"classes", "other", "missing": False, "background": True, "matrix"}``: the classes, then ``other``
        when some are summed, then the background last (the order of the matrix of objects).
    """
    count = len(rows)
    groups = [[i] for i in range(1, min(limit, count - 1) + 1)]
    rest = list(range(limit + 1, count))
    if rest:
        groups.append(rest)
    groups.append([0])
    total = numpy.asarray(matrix, dtype=numpy.int64)
    return {
        "classes": [rows[g[0]]["class"] for g in groups[: min(limit, count - 1)]],
        "other": bool(rest),
        "missing": False,
        "background": True,
        "matrix": [[int(total[numpy.ix_(a, b)].sum()) for b in groups] for a in groups],
    }


def report(scores: PixelScores, limit: int, worst: int) -> dict[str, Any]:
    """The numbers of a semantic segmentation evaluation.

    Args:
        scores: The counts of every image.
        limit: Classes of the matrix with their own row and column.
        worst: How many of the worst images to list.

    Returns:
        ``{"metrics", "classes", "confusion", "worst"}``; ``metrics`` has ``miou``, ``dice``,
        ``pixel_accuracy`` and ``pixels`` (the pixels compared).
    """
    full = scores.matrix.tolist()
    found = segmentation_eval.evaluation(full, scores.classes)
    rows = class_rows(full, scores.classes)
    present = [BACKGROUND, *scores.classes]
    order = [present.index(row["class"]) for row in rows]
    ordered = scores.matrix[numpy.ix_(order, order)]
    bad = sorted((score, image_id) for image_id, score in scores.scores.items() if score < 1.0)
    return {
        "metrics": {
            "miou": round(found["miou"], 6),
            "dice": round(found["dice"], 6),
            "pixel_accuracy": round(found["pixel_accuracy"], 6),
            "pixels": int(scores.matrix.sum()),
        },
        "classes": rows,
        "confusion": confusion(ordered, rows, limit),
        "worst": [image_id for _, image_id in bad[:worst]],
    }
