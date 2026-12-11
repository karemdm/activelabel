"""The scores of the semantic segmentation worker (``segmentation.py``).

IoU, Dice and pixel accuracy of each class and their means, from the confusion matrix of the pixels,
and the confidence intervals of the test part (from the matrix of each image).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

try:
    from activelabel.training.workers import metric_ci
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import metric_ci  # type: ignore[no-redef]


BACKGROUND = "background"


def ratio(a: float, b: float) -> float:
    """``a / b``, or 0.0 when ``b`` is zero.

    Args:
        a: Numerator.
        b: Denominator.

    Returns:
        The quotient, or 0.0.
    """
    return a / b if b else 0.0


def class_scores(matrix: list[list[int]], index: int) -> tuple[float, float, int, int]:
    """IoU, Dice, true pixels and predicted pixels of one class.

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``).
        index: Mask value of the class (0 is the background).

    Returns:
        ``(iou, dice, support, predicted)``.
    """
    tp = matrix[index][index]
    support = sum(matrix[index])
    predicted = sum(row[index] for row in matrix)
    return ratio(tp, support + predicted - tp), ratio(2 * tp, support + predicted), support, predicted


def mean_scores(matrix: list[list[int]]) -> tuple[float, float]:
    """Mean IoU and Dice over the object classes (not the background) present in truth or prediction.

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``) with the background at index 0.

    Returns:
        ``(mean IoU, mean Dice)``.
    """
    ious, dices = [], []
    for i in range(1, len(matrix)):
        iou, dice, support, predicted = class_scores(matrix, i)
        if support or predicted:
            ious.append(iou)
            dices.append(dice)
    return ratio(sum(ious), len(ious)), ratio(sum(dices), len(dices))


def pixel_accuracy(matrix: list[list[int]]) -> float:
    """Share of correctly classified pixels (background included).

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``).

    Returns:
        The pixel accuracy, 0..1.
    """
    return ratio(sum(matrix[i][i] for i in range(len(matrix))), sum(map(sum, matrix)))


def miou(matrix: list[list[int]]) -> float:
    """Mean IoU over the object classes present in truth or prediction (see :func:`mean_scores`).

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``) with the background at index 0.

    Returns:
        The mIoU, 0..1.
    """
    return mean_scores(matrix)[0]


def add_test_ci(out: Path, test: dict[str, Any], images: list[list[list[int]]], metric: str) -> None:
    """Keep the confusion matrix of each test image and add the interval of the selection metric (#964).

    Args:
        out: the output folder of the training.
        test: the test scores; ``ci`` is added when there is one.
        images: the ``[true][predicted]`` pixel counts of each test image.
        metric: the selection metric (``miou`` or ``pixel_accuracy``).
    """
    metric_ci.write_stats(out, {"task": "semantic", "matrices": images})
    score = pixel_accuracy if metric == "pixel_accuracy" else miou
    ci = metric_ci.segmentation_ci(images, metric, score, metric != "pixel_accuracy")
    if ci:
        test["ci"] = ci


def evaluation(matrix: list[list[int]], classes: list[str]) -> dict[str, Any]:
    """mIoU, Dice, pixel accuracy, per-class IoU / Dice and the confusion matrix.

    ``classes`` are the project classes; the matrix has the background as index 0 before them.
    The background is reported (``background_iou``, ``per_class``) but not in the means.

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``) with the background at index 0.
        classes: The project's classes (without the background).

    Returns:
        A dict with ``miou``, ``dice``, ``pixel_accuracy``, ``background_iou``, ``per_class``,
        ``confusion_matrix`` and ``classes`` (the background first).
    """
    names = [BACKGROUND, *classes]
    miou, dice = mean_scores(matrix)
    per_class = {}
    for i, name in enumerate(names):
        iou, d, support, _ = class_scores(matrix, i)
        per_class[name] = {"iou": iou, "dice": d, "support": support}
    return {
        "miou": miou,
        "dice": dice,
        "pixel_accuracy": pixel_accuracy(matrix),
        "background_iou": per_class[BACKGROUND]["iou"],
        "per_class": per_class,
        "confusion_matrix": matrix,
        "classes": names,
    }
