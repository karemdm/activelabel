"""YOLO (Ultralytics) text of an export: label lines and ``data.yaml``.

The inverse of :mod:`activelabel.annotations.yolo`, which reads the same shapes. The label lines are written
by :func:`activelabel.training.workers.yolo_lines.label_lines`, the one the YOLO worker uses for training
(#2385): ``cls cx cy w h`` for a box, ``cls x1 y1 x2 y2 ...`` for a polygon (the rings and holes of an object
joined into one, see :func:`activelabel.training.workers.rings.merge_shape`, so a hole stays empty) and
``cls cx cy w h x y v ...`` for a pose.
"""

from __future__ import annotations

from typing import Any

import yaml

from activelabel.labels.keypoints import flip_idx, schema_for
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.training.workers import yolo_lines

KINDS = {Task.DETECTION: "detection", Task.SEGMENTATION: "instance", Task.KEYPOINTS: "keypoints"}
"""The worker task name of each task a YOLO label file holds."""


def label_lines(
    task: Task, labels: list[Label], classes: list[str], keypoints: int | None = None
) -> list[str]:
    """The lines of the label file of one image, as the YOLO training writes them.

    Args:
        task: ``detection``, ``segmentation`` or ``keypoints``.
        labels: the objects of the image.
        classes: class names; a label's index in this list is its class number.
        keypoints: points per object of a pose version; None takes the number of the first object with
            points.

    Returns:
        One line per object: a box, a pose, or the polygon of a segmentation object (its rings and holes
        joined into one, so an object in several parts stays one object); objects without the shape of the
        task are left out. Empty for a background image.
    """
    index = {name: i for i, name in enumerate(classes)}
    if keypoints is None:
        keypoints = next((len(lb.keypoints) for lb in labels if lb.keypoints), 0)
    objects = [
        {
            "label": index[lb.label],
            "bbox": lb.bbox,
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
