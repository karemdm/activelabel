"""The scores of the image classification worker (``classification.py``).

The confusion matrix, the precision, recall and F1 of each class, the accuracy and the macro F1, and the
confidence intervals of the test part (from the hits of each image).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

try:
    from activelabel.training.workers import metric_ci
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import metric_ci  # type: ignore[no-redef]

ratio = metric_ci.ratio  # one definition, in the module both evaluations already import


def confusion_matrix(truth: list[int], predicted: list[int], n: int) -> list[list[int]]:
    """``matrix[true][predicted]`` counts.

    Args:
        truth: True class index of each image.
        predicted: Predicted class index of each image.
        n: Number of classes.

    Returns:
        The ``n`` by ``n`` matrix of counts.
    """
    matrix = [[0] * n for _ in range(n)]
    for t, p in zip(truth, predicted, strict=True):
        matrix[t][p] += 1
    return matrix


def per_class(matrix: list[list[int]], classes: list[str]) -> dict[str, dict[str, float]]:
    """Precision, recall, F1 and support of every class.

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``).
        classes: Class names, in the order of the matrix.

    Returns:
        ``{class: {"precision", "recall", "f1", "support"}}``.
    """
    out = {}
    for i, name in enumerate(classes):
        tp = matrix[i][i]
        support = sum(matrix[i])
        predicted = sum(row[i] for row in matrix)
        precision, recall = ratio(tp, predicted), ratio(tp, support)
        f1 = ratio(2 * precision * recall, precision + recall)
        out[name] = {"precision": precision, "recall": recall, "f1": f1, "support": support}
    return out


def accuracy(matrix: list[list[int]]) -> float:
    """Share of correct predictions.

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``).

    Returns:
        The accuracy, 0..1.
    """
    total = sum(map(sum, matrix))
    return ratio(sum(matrix[i][i] for i in range(len(matrix))), total)


def macro_f1(matrix: list[list[int]]) -> float:
    """Mean F1 over the classes that have images in the part (#2360).

    A class without images has no recall to measure: it is left out, as the evaluation of a saved model
    does. The images taken for it still lower the recall of their real class.

    Args:
        matrix: Confusion matrix (``matrix[true][predicted]``).

    Returns:
        The macro F1, 0..1.
    """
    n = len(matrix)
    scores = []
    for i in range(n):
        support = sum(matrix[i])
        predicted = sum(row[i] for row in matrix)
        if support == 0:
            continue
        tp = matrix[i][i]
        precision, recall = ratio(tp, predicted), ratio(tp, support)
        scores.append(ratio(2 * precision * recall, precision + recall))
    return ratio(sum(scores), len(scores))


def evaluation(truth: list[int], predicted: list[int], classes: list[str]) -> dict[str, Any]:
    """Accuracy, macro F1, per-class metrics and the confusion matrix.

    Args:
        truth: True class index of each image.
        predicted: Predicted class index of each image.
        classes: Class names.

    Returns:
        A dict with ``accuracy``, ``macro_f1``, ``per_class``, ``confusion_matrix``, ``classes`` and
        ``images``.
    """
    matrix = confusion_matrix(truth, predicted, len(classes))
    return {
        "accuracy": accuracy(matrix),
        "macro_f1": macro_f1(matrix),
        "per_class": per_class(matrix, classes),
        "confusion_matrix": matrix,
        "classes": list(classes),
        "images": len(truth),
    }


def add_test_ci(out: Path, test: dict[str, Any], truth: list[int], predicted: list[int], metric: str) -> None:
    """Keep the class of each test image and add the interval of the selection metric (#964).

    Args:
        out: the output folder of the training.
        test: the test scores (``classes`` gives the number of classes); ``ci`` is added when there is one.
        truth: true class index of each test image.
        predicted: predicted class index of each test image.
        metric: the selection metric (``accuracy`` or ``macro_f1``).
    """
    metric_ci.write_stats(out, {"task": "classification", "truth": truth, "predicted": predicted})
    score = macro_f1 if metric == "macro_f1" else accuracy
    ci = metric_ci.classification_ci(
        truth, predicted, len(test["classes"]), metric, score, metric == "macro_f1"
    )
    if ci:
        test["ci"] = ci
