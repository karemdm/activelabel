"""YOLO (Ultralytics) text of an export: label lines and ``data.yaml``.

The inverse of :mod:`activelabel.annotations.yolo`, which reads the same shapes. The label lines are written
by :func:`activelabel.training.workers.yolo_lines.label_lines`, the one the YOLO worker uses for training
(#2385): ``cls cx cy w h`` for a box, ``cls x1 y1 x2 y2 ...`` for a polygon (the rings and holes of an object
joined into one, see :func:`activelabel.training.workers.rings.merge_shape`, so a hole stays empty) and
``cls cx cy w h x y v ...`` for a pose.

The number of a class (#4284, as Continuous Learning) is the one it had in the YOLO dataset it was imported
from with a names file (``Project.yolo_names``), so a round trip keeps the numbers and the numbers no class
has keep the names of that file; a class added later comes after them. Without such names, classes all named
``class_<n>`` (a YOLO dataset read without a names file) keep ``n``, the gaps named by their number;
otherwise the number is the position among the classes (``class_numbers``, ``numbered_names``).
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

import yaml

from activelabel.labels.geometry import learned_pose_box
from activelabel.labels.keypoints import flip_idx, schema_for
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.training.workers import yolo_lines

KINDS = {Task.DETECTION: "detection", Task.SEGMENTATION: "instance", Task.KEYPOINTS: "keypoints"}
"""The worker task name of each task a YOLO label file holds."""
NUMBERED_CLASS = re.compile(r"class_(0|[1-9][0-9]*)")
"""The name a class of a YOLO dataset without a names file gets (see :mod:`activelabel.annotations.yolo`)."""


def source_numbers(classes: Sequence[str], source: Sequence[str]) -> list[int]:
    """The number each class had in the names file of the YOLO dataset it was imported from.

    Args:
        classes: the class names, in the order of the project.
        source: the names of that file, by number (compared ignoring case).

    Returns:
        By position, the first number of its name in ``source``; a class not there (or whose number an earlier
        class has) gets the next number after the names of the file, in order.
    """
    first: dict[str, int] = {}
    for place, name in enumerate(source):
        first.setdefault(name.lower(), place)
    taken: set[int] = set()
    kept: list[int | None] = []
    for name in classes:
        found = first.get(name.lower())
        kept.append(None if found is None or found in taken else found)
        if found is not None:
            taken.add(found)
    free = max(len(source), max(taken, default=-1) + 1)
    numbers: list[int] = []
    for number in kept:
        if number is None:
            numbers.append(free)
            free += 1
        else:
            numbers.append(number)
    return numbers


def class_numbers(classes: Sequence[str], source: Sequence[str] = ()) -> list[int]:
    """The YOLO number of each class of an export.

    Args:
        classes: the class names, in the order of the project.
        source: the names of the YOLO dataset they were imported from, by number (``Project.yolo_names``).

    Returns:
        By position: the source number (:func:`source_numbers`) when there are source names; else ``n`` when
        every class is a distinct ``class_<n>``; else its position from 0.
    """
    if source:
        return source_numbers(classes, source)
    found = [NUMBERED_CLASS.fullmatch(name) for name in classes]
    numbers = [int(match.group(1)) for match in found if match]
    if classes and len(numbers) == len(classes) and len(set(numbers)) == len(numbers):
        return numbers
    return list(range(len(classes)))


def numbered_names(classes: Sequence[str], source: Sequence[str] = ()) -> list[str]:
    """The names of ``data.yaml`` by number.

    Args:
        classes: the class names, in the order of the project.
        source: the names of the YOLO dataset they were imported from, by number.

    Returns:
        The class at each number, up to the last name of the source; a number no class has keeps the name of
        the source, else it is named ``class_<n>``.
    """
    by_number = dict(zip(class_numbers(classes, source), classes, strict=True))
    last = max(max(by_number, default=-1) + 1, len(source))
    return [by_number.get(n, source[n] if n < len(source) else f"class_{n}") for n in range(last)]


def label_lines(
    task: Task,
    labels: list[Label],
    classes: list[str],
    keypoints: int | None = None,
    source: Sequence[str] = (),
) -> list[str]:
    """The lines of the label file of one image, as the YOLO training writes them.

    Args:
        task: ``detection``, ``segmentation`` or ``keypoints``.
        labels: the objects of the image.
        classes: class names, in the order of the project.
        keypoints: points per object of a pose version; None takes the number of the first object with
            points.
        source: the names of the YOLO dataset the classes were imported from, by number: a class keeps its
            number there (:func:`class_numbers`); empty: its position.

    Returns:
        One line per object: a box, a pose (with the box the training learns, :func:`learned_pose_box`), or
        the polygon of a segmentation object (its rings and holes
        joined into one, so an object in several parts stays one object); objects without the shape of the
        task are left out. Empty for a background image.
    """
    index = dict(zip(classes, class_numbers(classes, source), strict=True))
    if keypoints is None:
        keypoints = next((len(lb.keypoints) for lb in labels if lb.keypoints), 0)
    objects = [
        {
            "label": index[lb.label],
            "bbox": learned_pose_box(lb) if task == Task.KEYPOINTS and lb.keypoints else lb.bbox,
            "polygons": lb.polygons,
            "holes": lb.holes,
            "keypoints": lb.keypoints,
        }
        for lb in labels
    ]
    return yolo_lines.label_lines(objects, KINDS[task], keypoints)


def data_yaml(
    parts: dict[str, str | list[str]],
    classes: list[str],
    keypoints: int = 0,
    schema: dict[str, Any] | None = None,
) -> str:
    """The text of a ``data.yaml``.

    Args:
        parts: the image folders of each key (``train``, ``val``, ``test``), relative to the file; a list for
            several folders.
        classes: class names, in class number order.
        keypoints: points per object (pose); 0 for the other tasks.
        schema: the keypoint names, flip pairs and skeleton of the project (see
            :mod:`activelabel.labels.keypoints`).

    Returns:
        The YAML text, with the dataset folder ``.`` (the folder of the file); a pose file also has the
        ``flip_idx`` of the schema's left/right pairs when they are defined.
    """
    data: dict[str, Any] = {"path": ".", **parts, "names": dict(enumerate(classes))}
    if keypoints:
        data["kpt_shape"] = [keypoints, 3]
        pairs = schema_for(schema, keypoints)["flip_pairs"]
        if pairs is not None:
            data["flip_idx"] = flip_idx(keypoints, pairs)
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False)
