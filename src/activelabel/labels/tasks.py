"""Computer vision tasks a project can have."""

from __future__ import annotations

from enum import StrEnum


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


#: Kinds of model task that can train and predict on tiles of large photos (#331).
TILE_KINDS = ("detection", "instance")

#: Why a regression project has no CVAT: it draws shapes and class tags, it keeps no number per image (#619).
CVAT_NO_VALUES_MESSAGE = "CVAT keeps shapes and class tags, not a number per image: use a CSV or JSON file."
