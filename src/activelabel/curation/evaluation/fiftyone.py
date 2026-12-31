"""Evaluating a saved model in FiftyOne (#611): its predictions, the evaluation and the numbers read back.

The model's predictions on one part of a dataset version go to the field ``eval_m<N>`` of the project's
FiftyOne dataset (``eval_m<N>_pred`` for a classification: FiftyOne's own ``eval_m<N>`` is then the sample
field that says whether the image was right), next to the ground truth, and FiftyOne runs
``evaluate_detections`` (with the mean average precision; a polygon is compared as a polyline by its IoU) or
``evaluate_classifications`` under the evaluation key ``eval_m<N>``. That registers the evaluation, so the
App's Model Evaluation panel lists it, and writes the ``eval_m<N>_tp``/``_fp``/``_fn`` fields the App can
filter. What ActiveLabel keeps from the results: the main metrics, the metrics of each class, the confusion
matrix and the worst images. A saved view ``evaluation m<N>`` holds the evaluated images.

A regression model (#960) is measured here, with :mod:`activelabel.curation.evaluation.regression`: the
predicted values go to ``eval_m<N>_pred`` and the absolute error of each target to ``eval_m<N>_errors``
(both ``{target: number}``), and ``eval_m<N>`` is the error of the image, which the App can sort by.
"""

from __future__ import annotations

from importlib.util import find_spec
from itertools import chain
from typing import Any

from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.optional import F, fo
from activelabel.curation.evaluation import keypoints, regression, semantic
from activelabel.curation.evaluation import objects as object_metrics
from activelabel.curation.runs import fiftyone_runs
from activelabel.fiftyone_bridge import fields
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

#: Tasks the evaluation handles.
TASKS = (Task.CLASSIFICATION, Task.DETECTION, Task.SEGMENTATION, Task.REGRESSION, Task.KEYPOINTS)
#: Classes shown in the confusion matrix (the most frequent ones; the rest are summed in one extra column).
MATRIX_CLASSES = 20
#: Classes listed with their own metrics.
REPORT_CLASSES = 100
#: Images listed as the worst ones.
WORST_IMAGES = 50
_AVERAGES = ("micro avg", "macro avg", "weighted avg", "accuracy")


def key_of(model: int) -> str:
    """The evaluation key of a model (also the field of its predictions for objects).

    Args:
        model: Number of the saved model.

    Returns:
        ``eval_m<N>``.
    """
    return f"eval_m{model}"


def view_name(model: int) -> str:
    """The saved view with the images a model was evaluated on.

    Args:
        model: Number of the saved model.

    Returns:
        ``evaluation m<N>``.
    """
    return fiftyone_runs.EVALUATION_VIEW.format(model)


def prediction_field(task: Task, model: int) -> str:
    """The sample field that holds a model's predictions.

    Args:
        task: Task of the project.
        model: Number of the saved model.

    Returns:
        ``eval_m<N>`` for objects; ``eval_m<N>_pred`` for a classification (the evaluation key is the
        name of the field FiftyOne writes there, so the two cannot share one) and a regression (the key
        holds the error of the image).
    """
    key = key_of(model)
    return f"{key}_pred" if task in (Task.CLASSIFICATION, Task.REGRESSION) else key


def refuse(task: Task, by_pixels: bool = False) -> None:
    """Stop for a project type that cannot be evaluated here.

    Args:
        task: Task of the project.
        by_pixels: Whether the model is measured by its pixels (a semantic segmentation model, #1760), which
            needs no ``shapely``.

    Raises:
        CodedError: ``evaluation_task_unsupported`` for a task not in :data:`TASKS`;
            ``evaluation_needs_shapely`` for a segmentation project when ``shapely`` (which FiftyOne
            compares polygons with) is not installed.
    """
    if task not in TASKS:
        raise CodedError(
            "evaluation_task_unsupported",
            f"A {task.value} model cannot be evaluated in FiftyOne here yet.",
            task=task.value,
        )
    if task is Task.SEGMENTATION and not by_pixels and find_spec("shapely") is None:
        raise CodedError(
            "evaluation_needs_shapely",
            "Evaluating polygons needs the shapely package. Add it with: pip install shapely",
            install="pip install shapely",
        )


def _prediction(task: Task, labels: list[Label]) -> Any:
    """The FiftyOne label of one image's predictions (an empty one when the model found nothing).

    Args:
        task: Task of the project.
        labels: The labels the model predicted (each with a ``score``).

    Returns:
        The label, or None for a classification the model did not make.
    """
    label = fields.fo_label(task, labels)
    if label is None and task is Task.DETECTION:
        return fo.Detections()
    if label is None and task is Task.SEGMENTATION:
        return fo.Polylines()
    return label


def _clean(dataset: Any, key: str, field: str) -> None:
    """Remove the previous evaluation of the model: its run and its fields (so a new one starts clean).

    Args:
        dataset: The project's FiftyOne dataset.
        key: The evaluation key.
        field: The field of the predictions.
    """
    if key in dataset.list_evaluations():
        dataset.delete_evaluation(key)
    for name in (field, key, f"{key}_tp", f"{key}_fp", f"{key}_fn", f"{key}_errors"):
        if dataset.has_sample_field(name):
            dataset.delete_sample_field(name)


def forget(dataset: Any, model: int) -> None:
    """Remove a deleted model's evaluation from the dataset: its evaluation, fields, run and saved view.

    Args:
        dataset: The project's FiftyOne dataset.
        model: Number of the deleted model.
    """
    key = key_of(model)
    _clean(
        dataset, key, f"{key}_pred"
    )  # the prediction field of a classification or regression; else the key
    fiftyone_runs.delete(dataset, fiftyone_runs.RUN_KEYS["evaluation"] + f"_m{model}")
    if dataset.has_saved_view(view_name(model)):
        dataset.delete_saved_view(view_name(model))


def per_class(report: dict[str, Any]) -> list[dict[str, Any]]:
    """The metrics of each class from FiftyOne's report, the most frequent first.

    Args:
        report: ``results.report()``.

    Returns:
        ``[{"class", "precision", "recall", "f1", "support"}]`` (at most :data:`REPORT_CLASSES`); a class
        with no image in the part has None scores (#2360): there is nothing of it to find.
    """
    rows: list[dict[str, Any]] = [
        {
            "class": str(name),
            **{
                key: round(float(row[source]), 6) if int(row["support"]) else None
                for key, source in (("precision", "precision"), ("recall", "recall"), ("f1", "f1-score"))
            },
            "support": int(row["support"]),
        }
        for name, row in report.items()
        if name not in _AVERAGES and isinstance(row, dict)
    ]
    return sorted(rows, key=lambda row: (-row["support"], row["class"]))[:REPORT_CLASSES]


def macro_f1(report: dict[str, Any]) -> float:
    """The mean F1 of the classes that have images in the part (#2360).

    FiftyOne's "macro avg" also counts a class only predicted, with an F1 of 0; the training's macro F1
    leaves it out, and so does this one.

    Args:
        report: ``results.report()``.

    Returns:
        The macro F1, 0..1 (0 without any class with images).
    """
    scores = [
        float(row["f1-score"])
        for name, row in report.items()
        if name not in _AVERAGES and isinstance(row, dict) and int(row["support"])
    ]
    return round(sum(scores) / len(scores), 6) if scores else 0.0


def confusion(
    results: Any, rows: list[dict[str, Any]], objects: bool, unpredicted: bool = False
) -> dict[str, Any]:
    """The confusion matrix of the most frequent classes (ground truth in rows, predictions in columns).

    The classes that are left out are summed in one extra row and column (``other``); for objects one more
    (``missing``) counts the objects with no match: a prediction with no ground truth (row) and a ground
    truth no prediction found (column). For a classification it counts, in its column, the images the model
    gave no class (``unpredicted``); without it those images would be missing from the matrix.

    Args:
        results: The FiftyOne evaluation results.
        rows: The classes with their metrics (:func:`per_class`), already in order of frequency.
        objects: Whether the evaluation is of objects (detections or polygons).
        unpredicted: Whether some image of a classification got no prediction.

    Returns:
        ``{"classes": [...], "other": bool, "missing": bool, "matrix": [[int]]}``; the extra row and column
        come after the classes, ``other`` first.
    """
    names = [row["class"] for row in rows[:MATRIX_CLASSES]]
    other = len(rows) > len(names)
    missing = objects or unpredicted
    matrix = results.confusion_matrix(classes=names, include_other=other, include_missing=missing)
    return {
        "classes": names,
        "other": other,
        "missing": missing,
        "matrix": [[int(value) for value in line] for line in matrix.tolist()],
    }


def worst_images(view: Any, key: str, field: str) -> list[str]:
    """The images of a classification the model got wrong, the most confident mistake first.

    Args:
        view: The evaluated samples.
        key: The evaluation key.
        field: The field of the predictions.

    Returns:
        At most :data:`WORST_IMAGES` image ids, the worst first.
    """
    ids, right, confidence = view.values(["image_id", key, f"{field}.confidence"])
    scored = [(float(conf or 0), i) for i, ok, conf in zip(ids, right, confidence, strict=True) if not ok]
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [str(image_id) for _, image_id in scored[:WORST_IMAGES]]


def class_notes(view: Any, field: str, worst: list[str]) -> dict[str, dict[str, Any]]:
    """What the model said on each of the worst images of a classification: real class, its class, score.

    Args:
        view: The evaluated samples.
        field: The field of the predictions.
        worst: The worst images (:func:`worst_images`).

    Returns:
        Image id to ``{"truth", "prediction", "score"}`` (``prediction`` None when the model made none).
    """
    wanted = set(worst)
    columns = view.values(
        ["image_id", f"{fields.GROUND_TRUTH}.label", f"{field}.label", f"{field}.confidence"]
    )
    return {
        str(i): {
            "truth": real,
            "prediction": guess,
            "score": None if score is None else round(float(score), 6),
        }
        for i, real, guess, score in zip(*columns, strict=True)
        if i in wanted
    }


def class_errors(view: Any, key: str, field: str) -> dict[str, list[str]]:
    """The images of a classification the model got wrong, by their real class (#4107).

    Args:
        view: The evaluated samples.
        key: The evaluation key.
        field: The field of the predictions.

    Returns:
        Real class to the ids of its images the model got wrong, the most confident mistake first; a class
        with no mistake is left out.
    """
    ids, right, real, confidence = view.values(
        ["image_id", key, f"{fields.GROUND_TRUTH}.label", f"{field}.confidence"]
    )
    scored = sorted(
        (-float(conf or 0), str(i), str(label))
        for i, ok, label, conf in zip(ids, right, real, confidence, strict=True)
        if not ok and label is not None
    )
    out: dict[str, list[str]] = {}
    for _, image_id, label in scored:
        out.setdefault(label, []).append(image_id)
    return out


def scored_notes(worst: list[str], scores: dict[str, Any], name: str) -> dict[str, dict[str, Any]]:
    """The score each of the worst images had, under the name of what it measures.

    Args:
        worst: The worst images.
        scores: Image id to its score.
        name: What the score is (``error``, ``oks`` or ``miou``).

    Returns:
        Image id to ``{name: score}``.
    """
    return {i: {name: scores.get(i)} for i in worst}


def evaluate(
    dataset: Any,
    task: Task,
    model: int,
    predictions: dict[str, list[Label]],
    truth: dict[str, list[Label]] | None = None,
    threshold: float = object_metrics.DEFAULT_THRESHOLD,
    pixels: semantic.PixelScores | None = None,
    spreads: dict[str, float] | None = None,
    sizes: dict[str, tuple[int, int]] | None = None,
) -> dict[str, Any]:
    """Write the predictions to the dataset, evaluate them in FiftyOne and read the results back.

    For objects the mAP is the one of every prediction; precision, recall, F1, their counts, the metrics of
    each class, the confusion matrix and the worst images count only the predictions at or above
    ``threshold`` (:mod:`activelabel.curation.evaluation.objects`).

    Args:
        dataset: The project's FiftyOne dataset (refreshed with the ground truth).
        task: Task of the project (one of :data:`TASKS`).
        model: Number of the saved model.
        predictions: Image id to the labels the model predicted (each with a ``score``), only the images
            of the evaluated part that a person reviewed (an image with no objects has no ground truth
            there, and every prediction on it is a false positive).
        truth: Image id to the objects a person drew: the poses of a keypoints evaluation
            (:func:`_keypoints`); the other tasks read the ground truth from the dataset.
        threshold: Lowest confidence of a prediction counted in the precision, recall and F1 of objects.
        pixels: The pixel counts of a semantic segmentation model (#1760): it is measured by them
            (:func:`_semantic`), not by FiftyOne's evaluation of objects.
        spreads: The standard deviation of each target in the model's training part, a regression's errors
            are divided by (:func:`regression.training_spreads`, #2598).
        sizes: Image id to its ``(width, height)``: the OKS of a keypoints evaluation is measured in pixels.

    Returns:
        ``{"kind", "view", "images", "metrics", "classes", "confusion", "worst", "worst_notes", "fields"}``;
        ``metrics`` has ``precision``, ``recall``, ``f1`` and ``map`` for objects (with the counts ``tp``,
        ``fp`` and ``fn`` and the ``threshold`` they were counted at),
        ``accuracy``, ``macro_f1`` for a classification. A regression has ``targets`` instead of ``classes``
        and ``confusion`` (:func:`_regression`); keypoints have neither (:func:`_keypoints`); a semantic
        segmentation has the scores of its pixels (:func:`_semantic`). ``worst_notes`` says, for each of the
        ``worst`` images, what went wrong: its false positives and misses (objects, with their ``boxes``,
        #2545), or its real class and the model's class and score (:func:`class_notes`, every wrong image).
        ``class_errors`` lists the wrong images of each class (:func:`class_errors`, #4107).

    Raises:
        CodedError: ``no_images_in_part`` when none of the images is in the dataset.
    """
    refuse(task, pixels is not None)
    key, field = key_of(model), prediction_field(task, model)
    present = set(dataset.values("image_id"))  # an image deleted meanwhile is left out
    values = {} if task is Task.REGRESSION else {i: _prediction(task, lbs) for i, lbs in predictions.items()}
    values = {i: label for i, label in values.items() if i in present}
    if task is Task.REGRESSION:
        return _regression(dataset, model, predictions, present, spreads or {})
    if pixels is not None:
        return _semantic(dataset, model, values, pixels)
    if task is Task.KEYPOINTS:
        return _keypoints(
            dataset, model, predictions, {i: lbs for i, lbs in (truth or {}).items() if i in present}, sizes
        )
    if not values:
        raise ConflictError("no_images_in_part", "None of the images of this part could be evaluated.")
    _clean(dataset, key, field)
    if task is Task.CLASSIFICATION:  # the type cannot be inferred when the model made no prediction at all
        dataset.add_sample_field(field, fo.EmbeddedDocumentField, embedded_doc_type=fo.Classification)
    dataset.set_values(field, values, key_field="image_id")
    view = dataset.match(F("image_id").is_in(list(values)))
    objects = task is not Task.CLASSIFICATION
    if objects:
        results = view.evaluate_detections(
            field, gt_field=fields.GROUND_TRUTH, eval_key=key, compute_mAP=True, progress=False
        )
        counts = object_metrics.image_counts(view, task, key, field, threshold)
        metrics: dict[str, Any] = {
            **object_metrics.totals(counts),
            "map": round(float(results.mAP()), 6),
            "threshold": threshold,
        }
        worst = object_metrics.worst(counts, WORST_IMAGES)
        shown = object_metrics.image_boxes(
            view.match(F("image_id").is_in(worst)), task, key, field, threshold
        )
        notes = {i: {"fp": counts[i][1], "fn": counts[i][2], "boxes": shown.get(i, [])} for i in worst}
        errors = object_metrics.class_errors(view, task, key, field, threshold)
        results = object_metrics.cut_results(results, threshold)
    else:
        results = view.evaluate_classifications(
            field, gt_field=fields.GROUND_TRUTH, eval_key=key, progress=False
        )
        worst = worst_images(view, key, field)
        errors = class_errors(
            view, key, field
        )  # every wrong image gets its note: the gallery opens them (#4107)
        notes = class_notes(view, field, [*worst, *chain.from_iterable(errors.values())])
    report = results.report()
    rows = per_class(report)
    if not objects:
        metrics = {
            "accuracy": round(float(results.metrics()["accuracy"]), 6),
            "macro_f1": macro_f1(report),
        }
    dataset.save_view(view_name(model), view, overwrite=True)
    return {
        "kind": "detection" if objects else "classification",
        "view": view_name(model),
        "images": len(view),
        "metrics": metrics,
        "classes": rows,
        "confusion": confusion(results, rows, objects, unpredicted=any(v is None for v in values.values())),
        "worst": worst,
        "worst_notes": notes,
        "class_errors": errors,
        "fields": list(
            dict.fromkeys([field, key, *([f"{key}_tp", f"{key}_fp", f"{key}_fn"] if objects else [])])
        ),
    }


def _regression(
    dataset: Any,
    model: int,
    predictions: dict[str, list[Label]],
    present: set[str],
    trained: dict[str, float],
) -> dict[str, Any]:
    """Measure a regression model's values against the real ones and write the errors to the dataset (#960).

    Args:
        dataset: The project's FiftyOne dataset (refreshed with the ground truth).
        model: Number of the saved model.
        predictions: Image id to the labels the model predicted (one value per target).
        present: Image ids that are in the dataset.
        trained: The standard deviation of each target in the model's training part; a target without one
            is divided by its spread in the evaluated images.

    Returns:
        ``{"kind": "regression", "view", "images", "metrics", "targets", "worst", "worst_notes", "fields"}``;
        ``metrics`` has ``rmse_norm``, ``mae_norm`` and ``r2`` (the mean over the targets; one target adds
        ``mae`` and ``rmse``) and ``targets`` the metrics of each target (:func:`regression.target_rows`).

    Raises:
        CodedError: ``no_images_in_part`` when no image has both a real and a predicted value.
    """
    key, field = key_of(model), prediction_field(Task.REGRESSION, model)
    guessed = {i: regression.predicted_values(lbs) for i, lbs in predictions.items() if i in present}
    targets = fields.fields_of(dataset)
    view = dataset.match(F("image_id").is_in(list(guessed)))
    columns = view.values(["image_id", *targets.values()]) if targets else [view.values("image_id")]
    truth = {
        str(image_id): {t: float(v) for t, v in zip(targets, row, strict=True) if v is not None}
        for image_id, *row in zip(*columns, strict=True)
    }
    errors = {i: regression.image_errors(real, guessed.get(i, {})) for i, real in truth.items()}
    errors = {i: found for i, found in errors.items() if found}
    if not errors:
        raise ConflictError("no_images_in_part", "None of the images of this part could be evaluated.")
    spread = {**regression.spreads({i: truth[i] for i in errors}), **trained}
    scores = {i: regression.image_score(found, spread) for i, found in errors.items()}
    _clean(dataset, key, field)
    for name, kind in ((field, fo.DictField), (f"{key}_errors", fo.DictField), (key, fo.FloatField)):
        dataset.add_sample_field(name, kind)
    view = dataset.match(F("image_id").is_in(list(errors)))
    dataset.set_values(field, {i: guessed[i] for i in errors}, key_field="image_id")
    dataset.set_values(
        f"{key}_errors",
        {i: {t: round(e, 6) for t, e in found.items()} for i, found in errors.items()},
        key_field="image_id",
    )
    dataset.set_values(key, scores, key_field="image_id")
    rows = regression.target_rows({i: truth[i] for i in errors}, guessed, spread)
    dataset.save_view(view_name(model), view, overwrite=True)
    return {
        "kind": "regression",
        "view": view_name(model),
        "images": len(errors),
        "metrics": regression.overall(rows),
        "targets": rows,
        "worst": (worst := regression.worst(scores, WORST_IMAGES)),
        "worst_notes": scored_notes(worst, scores, "error"),
        "fields": [field, f"{key}_errors", key],
    }


def _keypoints(
    dataset: Any,
    model: int,
    predictions: dict[str, list[Label]],
    truth: dict[str, list[Label]],
    sizes: dict[str, tuple[int, int]] | None = None,
) -> dict[str, Any]:
    """Measure a keypoints model's poses against the ones a person drew and write the scores (#960).

    Each evaluated image gets its mean OKS in the field ``eval_m<N>`` (:mod:`keypoints`).

    Args:
        dataset: The project's FiftyOne dataset.
        model: Number of the saved model.
        predictions: Image id to the poses the model predicted.
        truth: Image id to the objects a person drew, only the evaluated images that are in the dataset.
        sizes: Image id to its ``(width, height)``: the OKS is measured in pixels, as in COCO.

    Returns:
        ``{"kind": "keypoints", "view", "images", "metrics", "worst", "worst_notes", "fields"}``;
        ``metrics`` has ``oks`` (the mean OKS of the poses), ``found`` (the share at OKS 0.5 or more) and
        ``poses``.

    Raises:
        CodedError: ``no_images_in_part`` when no evaluated image has a pose.
    """
    key = key_of(model)
    scores, metrics = keypoints.evaluate_poses(
        {i: truth[i] for i in predictions if i in truth}, predictions, sizes
    )
    if not scores:
        raise ConflictError("no_images_in_part", "None of the images of this part could be evaluated.")
    _clean(dataset, key, key)
    dataset.add_sample_field(key, fo.FloatField)
    dataset.set_values(key, scores, key_field="image_id")
    view = dataset.match(F("image_id").is_in(list(scores)))
    dataset.save_view(view_name(model), view, overwrite=True)
    return {
        "kind": "keypoints",
        "view": view_name(model),
        "images": len(scores),
        "metrics": metrics,
        "worst": (worst := keypoints.worst(scores, WORST_IMAGES)),
        "worst_notes": scored_notes(worst, scores, "oks"),
        "fields": [key],
    }


def _semantic(
    dataset: Any, model: int, values: dict[str, Any], pixels: semantic.PixelScores
) -> dict[str, Any]:
    """Keep a semantic segmentation model's predictions and the IoU of each image in the dataset (#1760).

    The polygons the model's masks became go to ``eval_m<N>_pred`` (to see them next to the ground truth) and
    the mean IoU of each image to ``eval_m<N>``, which the App can sort by.

    Args:
        dataset: The project's FiftyOne dataset.
        model: Number of the saved model.
        values: Image id to the FiftyOne polylines of its predictions (only images in the dataset).
        pixels: The pixel counts of the evaluated images (:class:`semantic.PixelScores`).

    Returns:
        ``{"kind": "semantic", "view", "images", "metrics", "classes", "confusion", "worst", "worst_notes",
        "fields"}`` (:func:`semantic.report`).

    Raises:
        CodedError: ``no_images_in_part`` when no evaluated image is in the dataset.
    """
    key, field = key_of(model), f"{key_of(model)}_pred"
    scores = {i: score for i, score in pixels.scores.items() if i in values}
    if not scores:
        raise ConflictError("no_images_in_part", "None of the images of this part could be evaluated.")
    _clean(dataset, key, field)
    dataset.add_sample_field(field, fo.EmbeddedDocumentField, embedded_doc_type=fo.Polylines)
    dataset.add_sample_field(key, fo.FloatField)
    dataset.set_values(field, {i: values[i] for i in scores}, key_field="image_id")
    dataset.set_values(key, scores, key_field="image_id")
    view = dataset.match(F("image_id").is_in(list(scores)))
    dataset.save_view(view_name(model), view, overwrite=True)
    found = semantic.report(pixels, MATRIX_CLASSES, WORST_IMAGES)
    return {
        "kind": "semantic",
        "view": view_name(model),
        "images": len(scores),
        **found,
        "worst_notes": scored_notes(found["worst"], scores, "miou"),
        "fields": [field, key],
    }
