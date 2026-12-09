"""The labels the operators work on: list, delete and restore them, and accept pre-annotations.

Everything here reads and writes the dataset only; the dialogs and the execution store are in
``__init__.py``. Plain FiftyOne code, loaded by FiftyOne with the rest of the plugin.
"""

from __future__ import annotations

from typing import Any

import fiftyone as fo

from .texts import say

FIELD = "ground_truth"  # the reviewed labels (activelabel.fiftyone_bridge.fields.GROUND_TRUTH)
PREDICTIONS = "predictions"  # the pre-annotations (activelabel.fiftyone_bridge.fields.PREDICTIONS)
FIELDS = (FIELD, PREDICTIONS)
MODEL_ATTRIBUTE = "activelabel_model"  # the model of a pre-annotation (annotate.fo_labels.MODEL_ATTRIBUTE)
LISTS = {"Detections": "detections", "Polylines": "polylines"}  # label list attribute of each list type
#: The values that hold pre-annotations to accept: the lists above and poses (shown, not edited, in the App).
ACCEPT_LISTS = {**LISTS, "Keypoints": "keypoints"}


def label_list(value: Any, lists: dict[str, str] = LISTS) -> list[Any] | None:
    """The list of labels of a label value (boxes or polygons, or the types of ``lists``).

    Args:
        value: the value of the field (``Detections``, ``Polylines`` or anything else).
        lists: the list attribute of each label type that holds a list.

    Returns:
        The list held by the value, or None when the value holds no such list.
    """
    attr = lists.get(type(value).__name__)
    return None if attr is None else getattr(value, attr)


def field_value(sample: Any, name: str) -> Any:
    """The value of a label field of a sample, or None when the dataset has no such field.

    Args:
        sample: the sample.
        name: the field.

    Returns:
        The value, or None.
    """
    return sample[name] if sample.has_field(name) else None


def corner(label: Any) -> tuple[int, int]:
    """Where a label starts on the image, in percent, to tell labels of the same class apart.

    Args:
        label: a ``Detection`` (its ``bounding_box``) or a ``Polyline`` (its first point).

    Returns:
        ``(x, y)`` in whole percents; ``(0, 0)`` when the label has no position.
    """
    box = getattr(label, "bounding_box", None)
    if box:
        return round(box[0] * 100), round(box[1] * 100)
    points = getattr(label, "points", None) or []
    first = points[0][0] if points and points[0] else None
    return (round(first[0] * 100), round(first[1] * 100)) if first else (0, 0)


def score_of(label: Any) -> float:
    """The confidence of a pre-annotation (0 when it has none, e.g. one drawn in the App).

    Args:
        label: a FiftyOne label.

    Returns:
        The confidence, from 0 to 1.
    """
    value = getattr(label, "confidence", None)
    return float(value) if isinstance(value, (int, float)) and value == value else 0.0


def item_text(name: str, label: Any, n: int) -> str:
    """How the delete dialog names a label: class, number, and for a pre-annotation its confidence.

    Args:
        name: the field of the label.
        label: the label.
        n: its number among the labels of its class in that field.

    Returns:
        The text.
    """
    x, y = corner(label)
    if name == PREDICTIONS:
        return say("item_pre", label=label.label, n=n, score=round(score_of(label) * 100), x=x, y=y)
    return say("item", label=label.label, n=n, x=x, y=y)


def candidates(dataset: Any, current: str | None, selected: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The labels the dialog offers: those of the image shown, or else the labels selected in the App.

    Args:
        dataset: the dataset open in the App.
        current: id of the sample shown in the image window, or None.
        selected: the labels selected in the App (``sample_id``, ``field``, ``label_id``).

    Returns:
        ``{sample_id, label_id, text, ticked}`` per label: ``ground_truth`` first, then the
        pre-annotations, each in the order of the image's list.
    """
    ours = [s for s in selected if s.get("field") in FIELDS]
    chosen = {s.get("label_id") for s in ours}
    samples = [current] if current else sorted({s["sample_id"] for s in ours})
    out: list[dict[str, Any]] = []
    for sample_id in samples:
        sample = dataset[sample_id]
        for name in FIELDS:
            labels = label_list(field_value(sample, name)) or []
            if not current:
                labels = [x for x in labels if x.id in chosen]
            counts: dict[str, int] = {}
            for label in labels:
                counts[label.label] = counts.get(label.label, 0) + 1
                out.append(
                    {
                        "sample_id": sample_id,
                        "label_id": label.id,
                        "text": item_text(name, label, counts[label.label]),
                        "ticked": label.id in chosen,
                    }
                )
    return out


def delete_labels(dataset: Any, picked: list[tuple[str, str]]) -> list[dict[str, Any]]:
    """Delete labels of ``ground_truth`` or ``predictions`` and return what was deleted, to undo it.

    Args:
        dataset: the dataset.
        picked: ``(sample_id, label_id)`` of the labels to delete.

    Returns:
        ``{sample_id, field, kind, labels}`` per image and field; ``labels`` holds the deleted labels as
        dicts, with their ids.
    """
    by_sample: dict[str, set[str]] = {}
    for sample_id, label_id in picked:
        by_sample.setdefault(sample_id, set()).add(label_id)
    removed: list[dict[str, Any]] = []
    for sample_id, ids in by_sample.items():
        sample = dataset[sample_id]
        found = []
        for name in FIELDS:
            value = field_value(sample, name)
            labels = label_list(value)
            gone = [x for x in labels or [] if x.id in ids]
            if not gone:
                continue
            setattr(value, LISTS[type(value).__name__], [x for x in labels or [] if x.id not in ids])
            found.append(
                {
                    "sample_id": sample_id,
                    "field": name,
                    "kind": type(value).__name__,
                    "labels": [x.to_dict() for x in gone],
                }
            )
        if found:
            sample.save()
            removed += found
    return removed


def take_back(sample: Any, entry: dict[str, Any]) -> None:
    """Take out of ``ground_truth`` the labels an acceptance moved there (part of its undo).

    Args:
        sample: the sample (saved by the caller).
        entry: what :func:`accept_predictions` recorded for that sample (``moved``, ``replaced``).
    """
    moved = set(entry.get("moved") or [])
    value = field_value(sample, FIELD)
    if value is None or not moved:
        return
    if type(value).__name__ == "Classification":
        if value.id in moved:
            replaced = entry.get("replaced")
            sample[FIELD] = fo.Label.from_dict(replaced) if replaced else None
        return
    labels = label_list(value, ACCEPT_LISTS)
    if labels is not None:
        setattr(value, ACCEPT_LISTS[type(value).__name__], [x for x in labels if x.id not in moved])


def restore_labels(dataset: Any, removed: list[dict[str, Any]]) -> int:
    """Undo :func:`delete_labels` or :func:`accept_predictions`; a label whose id is there again is skipped.

    Args:
        dataset: the dataset.
        removed: what :func:`delete_labels` or :func:`accept_predictions` returned (an entry without
            ``field`` is of ``ground_truth``, as an older version recorded it).

    Returns:
        How many labels came back.
    """
    count = 0
    for entry in removed:
        sample = dataset[entry["sample_id"]]
        name = entry.get("field", FIELD)
        kind = entry["kind"]
        take_back(sample, entry)
        back = [fo.Label.from_dict(d) for d in entry["labels"]]
        value = field_value(sample, name)
        if kind == "Classification":
            if back and (value is None or value.id != back[0].id):
                sample[name] = back[0]
                count += 1
            sample.save()
            continue
        if value is None:
            value = getattr(fo, kind)()
        labels = label_list(value, ACCEPT_LISTS)
        if labels is None:
            continue
        have = {x.id for x in labels}
        back = [x for x in back if x.id not in have]
        setattr(value, ACCEPT_LISTS[kind], labels + back)
        sample[name] = value
        sample.save()
        count += len(back)
    return count


def predictions_in(value: Any) -> list[Any]:
    """The pre-annotations a ``predictions`` value holds.

    Args:
        value: a ``Classification``, a list type of :data:`ACCEPT_LISTS`, or None.

    Returns:
        The labels (one for a classification), or an empty list.
    """
    if value is None:
        return []
    if type(value).__name__ == "Classification":
        return [value] if value.label else []
    return list(label_list(value, ACCEPT_LISTS) or [])


def reviewed_copy(label: Any) -> Any:
    """A pre-annotation as a reviewed label: the same label and id, without confidence or model.

    Args:
        label: the pre-annotation.

    Returns:
        A new FiftyOne label.
    """
    data = label.to_dict()
    data.pop(MODEL_ATTRIBUTE, None)
    data["confidence"] = None
    return fo.Label.from_dict(data)


def chosen(labels: list[Any], picked: set[str] | None, min_score: float) -> list[Any]:
    """The pre-annotations to accept among ``labels``.

    Args:
        labels: the pre-annotations of one image.
        picked: ids of the labels chosen in the App, or None for all of them.
        min_score: the lowest confidence accepted.

    Returns:
        The labels chosen with at least that confidence, in their order.
    """
    return [x for x in labels if (picked is None or x.id in picked) and score_of(x) >= min_score]


def count_chosen(
    dataset: Any, sample_ids: list[str], picked: set[str] | None, min_score: float
) -> tuple[int, int]:
    """How many pre-annotations of these images an acceptance would take, of how many.

    Args:
        dataset: the dataset.
        sample_ids: the images.
        picked: ids of the labels chosen in the App, or None for all of them.
        min_score: the lowest confidence accepted.

    Returns:
        ``(accepted, pre-annotations of the images)``.
    """
    if not dataset.has_sample_field(PREDICTIONS) or not sample_ids:
        return 0, 0
    accepted = total = 0
    for value in dataset.select(sample_ids).values(PREDICTIONS):
        labels = predictions_in(value)
        total += len(labels)
        accepted += len(chosen(labels, picked, min_score))
    return accepted, total


def accept_predictions(
    dataset: Any,
    sample_ids: list[str],
    picked: set[str] | None = None,
    min_score: float = 0.0,
    discard_rest: bool = False,
) -> list[dict[str, Any]]:
    """Move pre-annotations from ``predictions`` to ``ground_truth``, keeping their ids.

    An accepted label loses its confidence and model: it is a reviewed label now. A classification
    replaces the class of the image.

    Args:
        dataset: the dataset.
        sample_ids: the images to work on.
        picked: ids of the pre-annotations chosen in the App, or None for all of those images.
        min_score: the lowest confidence accepted.
        discard_rest: also delete the pre-annotations of those images that were not accepted.

    Returns:
        What changed, for the undo (:func:`restore_labels`): ``{sample_id, field, kind, labels, moved,
        replaced}`` per image, where ``labels`` are the pre-annotations taken out of ``predictions`` (as
        dicts), ``moved`` the ids now in ``ground_truth`` and ``replaced`` the class a classification
        replaced (or None).
    """
    if not dataset.has_sample_field(PREDICTIONS):
        return []
    changes: list[dict[str, Any]] = []
    for sample_id in sample_ids:
        sample = dataset[sample_id]
        value = sample[PREDICTIONS]
        labels = predictions_in(value)
        accepted = chosen(labels, picked, min_score)
        taken = {x.id for x in accepted}
        rest = [x for x in labels if x.id not in taken]
        dropped = rest if discard_rest else []
        if not accepted and not dropped:
            continue
        kind = type(value).__name__
        entry = {
            "sample_id": sample_id,
            "field": PREDICTIONS,
            "kind": kind,
            "labels": [x.to_dict() for x in accepted + dropped],
            "moved": [x.id for x in accepted],
            "replaced": None,
        }
        truth = sample[FIELD]
        if kind == "Classification":
            if accepted:
                entry["replaced"] = truth.to_dict() if truth is not None else None
                sample[FIELD] = reviewed_copy(accepted[0])
            sample[PREDICTIONS] = None
        else:
            if accepted:
                truth = truth if truth is not None else getattr(fo, kind)()
                attr = ACCEPT_LISTS[kind]
                setattr(truth, attr, list(getattr(truth, attr)) + [reviewed_copy(x) for x in accepted])
                sample[FIELD] = truth
            setattr(value, ACCEPT_LISTS[kind], [] if discard_rest else rest)
        sample.save()
        changes.append(entry)
    return changes
