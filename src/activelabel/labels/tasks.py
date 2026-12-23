"""Computer vision tasks a project can have."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from enum import StrEnum
from typing import Any


@dataclass(frozen=True)
class TaskCapabilities:
    """What a task of project supports: the one place the server and the interface read it from (#1915).

    Attributes:
        export_formats: the formats a dataset version of the task exports to, in the order of the buttons
            (YOLO and COCO hold no number per image, COCO no label for a whole image).
        cvat: CVAT can hold the labels (it draws shapes and class tags, no number per image).
        fiftyone_edit: the FiftyOne App can edit the labels (it does not edit keypoints, and the values of a
            regression project are edited in ActiveLabel).
        numeric_targets: the classes are numeric targets, one number per image and target.
        single_class: one class for the whole image, so the class counts are image counts.
        objects: the labels are objects drawn on the image (boxes, masks or points).
        keypoint_schema: the project has named points per object, with their pairs and skeleton.
        segmentation_mode: the project chooses between instance and semantic segmentation.
    """

    export_formats: tuple[str, ...]
    cvat: bool = True
    fiftyone_edit: bool = True
    numeric_targets: bool = False
    single_class: bool = False
    objects: bool = False
    keypoint_schema: bool = False
    segmentation_mode: bool = False

    def as_dict(self) -> dict[str, Any]:
        """The capabilities as the API sends them.

        Returns:
            One key per attribute; ``export_formats`` is a list.
        """
        out = asdict(self)
        out["export_formats"] = list(self.export_formats)
        return out


class Task(StrEnum):
    """Task of a project. The value is what the API and the files use."""

    CLASSIFICATION = "classification"  # one class per image
    DETECTION = "detection"  # boxes
    SEGMENTATION = "segmentation"  # instance masks / polygons
    KEYPOINTS = "keypoints"  # pose: points per object
    REGRESSION = "regression"  # one or more numbers per image (#619): the "classes" are the targets

    @property
    def label_type(self) -> str:
        """FiftyOne label type of the ground truth of this task.

        Returns:
            The name of the FiftyOne label class (``Classification``, ``Detections``, ``Keypoints``...).
        """
        return {
            Task.CLASSIFICATION: "Classification",
            Task.DETECTION: "Detections",
            Task.SEGMENTATION: "Detections",  # Detections with masks (or Polylines from polygons)
            Task.KEYPOINTS: "Keypoints",
            Task.REGRESSION: "Regression",
        }[self]

    @property
    def capabilities(self) -> TaskCapabilities:
        """What this task supports (see :class:`TaskCapabilities`).

        Returns:
            The capabilities of the task.
        """
        return _CAPABILITIES[self]


_CAPABILITIES = {
    Task.CLASSIFICATION: TaskCapabilities(("yolo",), single_class=True),
    Task.DETECTION: TaskCapabilities(("yolo", "coco"), objects=True),
    Task.SEGMENTATION: TaskCapabilities(("yolo", "coco"), objects=True, segmentation_mode=True),
    Task.KEYPOINTS: TaskCapabilities(
        ("yolo", "coco"), fiftyone_edit=False, objects=True, keypoint_schema=True
    ),
    Task.REGRESSION: TaskCapabilities(("csv",), cvat=False, fiftyone_edit=False, numeric_targets=True),
}


#: Kinds of model task that can train and predict on tiles of large photos (#331).
TILE_KINDS = ("detection", "instance")

#: Why a regression project has no CVAT: it draws shapes and class tags, it keeps no number per image (#619).
CVAT_NO_VALUES_MESSAGE = "CVAT keeps shapes and class tags, not a number per image: use a CSV or JSON file."
