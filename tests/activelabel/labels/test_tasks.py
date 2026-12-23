import json
from pathlib import Path

import pytest

from activelabel.labels.tasks import Task


def test_values_are_what_the_api_and_the_files_use():
    assert [t.value for t in Task] == [
        "classification",
        "detection",
        "segmentation",
        "keypoints",
        "regression",
    ]
    assert Task("detection") is Task.DETECTION


def test_an_unknown_task_is_refused():
    with pytest.raises(ValueError):
        Task("tracking")


@pytest.mark.parametrize(
    ("task", "label_type"),
    [
        (Task.CLASSIFICATION, "Classification"),
        (Task.DETECTION, "Detections"),
        (Task.SEGMENTATION, "Detections"),
        (Task.KEYPOINTS, "Keypoints"),
        (Task.REGRESSION, "Regression"),
    ],
)
def test_label_type_is_the_fiftyone_type_of_the_ground_truth(task, label_type):
    assert task.label_type == label_type


def test_a_task_compares_equal_to_its_text():
    assert Task.KEYPOINTS == "keypoints"


#: What each task supported before the descriptor (#1915): the rules the server and the screens repeated.
SUPPORTED = {
    Task.CLASSIFICATION: {
        "export_formats": ["yolo"],
        "cvat": True,
        "fiftyone_edit": True,
        "single_class": True,
    },
    Task.DETECTION: {
        "export_formats": ["yolo", "coco"],
        "cvat": True,
        "fiftyone_edit": True,
        "objects": True,
    },
    Task.SEGMENTATION: {
        "export_formats": ["yolo", "coco"],
        "cvat": True,
        "fiftyone_edit": True,
        "objects": True,
        "segmentation_mode": True,
    },
    Task.KEYPOINTS: {
        "export_formats": ["yolo", "coco"],
        "cvat": True,
        "objects": True,
        "keypoint_schema": True,
    },
    Task.REGRESSION: {"export_formats": ["csv"], "numeric_targets": True},
}


@pytest.mark.parametrize("task", list(Task))
def test_the_capabilities_of_every_task_keep_the_rules_of_before(task):
    flags = ("cvat", "fiftyone_edit", "numeric_targets", "single_class", "objects")
    expected = {flag: False for flag in (*flags, "keypoint_schema", "segmentation_mode")} | SUPPORTED[task]
    assert task.capabilities.as_dict() == expected


def test_every_task_has_capabilities_and_exports_somewhere():
    assert all(task.capabilities.export_formats for task in Task)


def test_the_copy_the_interface_tests_use_is_the_one_the_server_sends():
    copy = Path(__file__).parents[2] / "js" / "helpers" / "capabilities.json"
    assert json.loads(copy.read_text(encoding="utf-8")) == {
        task.value: task.capabilities.as_dict() for task in Task
    }
