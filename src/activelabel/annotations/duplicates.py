"""Tell whether a label of an annotation file is already among those of an image ("Add objects" mode)."""

from __future__ import annotations

import math

from PIL import Image, ImageChops, ImageDraw

from activelabel.annotations.models import MAX_EXAMPLES
from activelabel.labels.geometry import box_iou, label_box
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

SAME_IOU = 0.95  # boxes and polygons with this much overlap (and the same class) are the same object
POINT_TOLERANCE = 0.01  # keypoints closer than this (relative units) are at the same place
MASK_SIZE = 256  # polygons are compared as masks of this many pixels per side


def _mask_iou(a: Label, b: Label) -> float:
    """Intersection over union of the areas the polygons of two objects cover, less their holes.

    Args:
        a: the first object (relative ``[x, y]`` points).
        b: the second object.

    Returns:
        A value from 0 to 1; 0 when either covers no area.
    """
    masks = []
    for label in (a, b):
        mask = Image.new("L", (MASK_SIZE, MASK_SIZE), 0)
        draw = ImageDraw.Draw(mask)
        for rings, fill in ((label.polygons or [], 255), (label.holes or [], 0)):
            for ring in rings:
                if len(ring) >= 3:
                    draw.polygon([(p[0] * MASK_SIZE, p[1] * MASK_SIZE) for p in ring], fill=fill)
        masks.append(mask)
    inter = ImageChops.multiply(masks[0], masks[1]).histogram()[255]
    union = ImageChops.lighter(masks[0], masks[1]).histogram()[255]
    return inter / union if union else 0.0


def _same_points(a: Label, b: Label) -> bool:
    """Whether two pose objects have the same visible points at the same places.

    Args:
        a: first label.
        b: second label.

    Returns:
        True when both have as many points, the same ones are visible and each visible point moved by
        less than :data:`POINT_TOLERANCE`.
    """
    pa, pb = a.keypoints or [], b.keypoints or []
    if len(pa) != len(pb):
        return False
    return all(
        (p[2] > 0) == (q[2] > 0) and (p[2] <= 0 or math.dist(p[:2], q[:2]) <= POINT_TOLERANCE)
        for p, q in zip(pa, pb, strict=True)
    )


def same_object(a: Label, b: Label) -> bool:
    """Whether two objects have the same class and the same place (ignoring the case of the class).

    Args:
        a: a label.
        b: another label.

    Returns:
        True for the same class and: keypoints at the same places, polygons whose masks overlap with an IoU
        of at least :data:`SAME_IOU`, or boxes that do.
    """
    if a.label.lower() != b.label.lower():
        return False
    if a.keypoints or b.keypoints:
        return _same_points(a, b)
    if a.polygons and b.polygons:
        return _mask_iou(a, b) >= SAME_IOU
    box_a, box_b = label_box(a), label_box(b)
    return bool(box_a and box_b and box_iou(box_a, box_b) >= SAME_IOU)


def _present(task: Task, label: Label, current: list[Label]) -> bool:
    """Whether ``label`` adds nothing to the labels of an image.

    Args:
        task: task of the labels.
        label: a label of the file.
        current: the labels the image has (and those already added).

    Returns:
        Classification and regression: a label of that class or target is there. Objects: an equal
        object is there.
    """
    if task in (Task.CLASSIFICATION, Task.REGRESSION):
        return any(c.label.lower() == label.label.lower() for c in current)
    return any(same_object(label, c) for c in current)


def add_labels(task: Task, current: list[Label], incoming: list[Label]) -> tuple[list[Label], int]:
    """The labels of ``incoming`` that an image that already has ``current`` does not have yet.

    Classification keeps the image's class: an image that is annotated takes nothing (one class per image).
    Regression adds the targets the image has no value for. Boxes, polygons and points are added unless
    an object of the same class is at the same place (:func:`same_object`); that includes duplicates inside
    ``incoming``.

    Args:
        task: task of the labels.
        current: labels the image has now.
        incoming: labels of the files for the image.

    Returns:
        ``(entering, skipped)``: the labels to append, in order, and how many were left out as present.
    """
    if task is Task.CLASSIFICATION and current:
        return [], len(incoming)
    entering: list[Label] = []
    for label in incoming:
        if _present(task, label, current + entering):
            continue
        entering.append(label)
    return entering, len(incoming) - len(entering)


def repeated_in(
    task: Task, labels: dict[str, list[Label]], names: dict[str, str] | None = None
) -> tuple[int, list[str]]:
    """The objects of the files that repeat another object of the same image (same class, same place).

    Args:
        task: task of the labels; only objects (boxes, polygons, points) can repeat.
        labels: the labels of the files, per image id.
        names: ``{image id: file name}`` for the examples (the id is shown for an image not in it).

    Returns:
        ``(count, examples)``: how many objects repeat an earlier one of their image, and up to
        :data:`MAX_EXAMPLES` ``"image · class"`` examples, in the order of the files.
    """
    if task in (Task.CLASSIFICATION, Task.REGRESSION):
        return 0, []
    count = 0
    examples: list[str] = []
    for key, items in labels.items():
        if len(items) < 2:
            continue
        entering, _ = add_labels(task, [], items)
        count += len(items) - len(entering)
        if len(entering) < len(items) and len(examples) < MAX_EXAMPLES:
            kept = {id(lb) for lb in entering}
            for lb in items:
                text = f"{(names or {}).get(key, key)} \u00b7 {lb.label}"
                if id(lb) not in kept and text not in examples and len(examples) < MAX_EXAMPLES:
                    examples.append(text)
    return count, examples
