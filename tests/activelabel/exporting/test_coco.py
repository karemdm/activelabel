"""The COCO document of an export."""

import numpy
import pytest

from activelabel.exporting.coco import coco_document
from activelabel.labels.geometry import pose_box
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

CLASSES = ["cat", "dog"]


def test_boxes_are_in_pixels_with_categories_from_one():
    doc = coco_document(
        Task.DETECTION, [("a.jpg", 200, 100, [Label("dog", bbox=[0.1, 0.2, 0.5, 0.5])])], CLASSES
    )
    assert doc["categories"] == [
        {"id": 1, "name": "cat", "supercategory": ""},
        {"id": 2, "name": "dog", "supercategory": ""},
    ]
    assert doc["images"] == [{"id": 1, "file_name": "a.jpg", "width": 200, "height": 100}]
    (ann,) = doc["annotations"]
    assert ann["image_id"] == 1 and ann["category_id"] == 2 and ann["iscrowd"] == 0 and ann["id"] == 1
    assert ann["bbox"] == pytest.approx([20, 20, 100, 50]) and ann["area"] == pytest.approx(5000)


def test_an_image_without_labels_is_listed_without_annotations():
    doc = coco_document(Task.DETECTION, [("a.jpg", 10, 10, []), ("b.jpg", 10, 10, [])], CLASSES)
    assert [i["id"] for i in doc["images"]] == [1, 2] and doc["annotations"] == []


def test_polygons_give_segmentation_area_and_box():
    square = [[0.0, 0.0], [0.5, 0.0], [0.5, 0.5], [0.0, 0.5]]
    doc = coco_document(Task.SEGMENTATION, [("a.jpg", 100, 100, [Label("cat", polygons=[square])])], CLASSES)
    (ann,) = doc["annotations"]
    assert ann["segmentation"] == [[0, 0, 50, 0, 50, 50, 0, 50]]
    assert ann["area"] == pytest.approx(2500) and ann["bbox"] == pytest.approx([0, 0, 50, 50])


def test_keypoints_are_flat_triples_and_the_categories_name_them():
    label = Label("cat", bbox=[0.1, 0.1, 0.5, 0.5], keypoints=[[0.2, 0.2, 2], [0.0, 0.0, 0]])
    doc = coco_document(Task.KEYPOINTS, [("a.jpg", 100, 50, [label])], CLASSES, keypoints=2)
    (ann,) = doc["annotations"]
    assert ann["keypoints"] == pytest.approx([20, 10, 2, 0, 0, 0]) and ann["num_keypoints"] == 1
    assert doc["categories"][0]["keypoints"] == ["kp1", "kp2"]


def test_a_pose_without_a_box_gets_the_box_of_the_annotator_round_its_labeled_points():
    # a pose drawn in the annotator has no box: it was left out of the export; it gets the margin (#4374)
    label = Label("cat", keypoints=[[0.2, 0.2, 2], [0.6, 0.4, 1], [0.9, 0.9, 0]])
    doc = coco_document(Task.KEYPOINTS, [("a.jpg", 100, 50, [label])], CLASSES, keypoints=3)
    (ann,) = doc["annotations"]
    x, y, w, h = pose_box(label.keypoints)
    assert ann["bbox"] == pytest.approx([x * 100, y * 50, w * 100, h * 50])
    assert ann["area"] == pytest.approx(w * 100 * h * 50) and ann["bbox"][2] > 40
    assert ann["num_keypoints"] == 2


def test_an_object_without_a_box_or_polygon_is_left_out():
    doc = coco_document(Task.DETECTION, [("a.jpg", 10, 10, [Label("cat")])], CLASSES)
    assert doc["annotations"] == []


SCHEMA = {"names": ["nose", "left_eye"], "flip_pairs": [[0, 1]], "skeleton": [[0, 1]]}


def test_the_categories_carry_the_schema_names_and_a_one_based_skeleton():
    label = Label("cat", bbox=[0.1, 0.1, 0.5, 0.5], keypoints=[[0.2, 0.2, 2], [0.4, 0.4, 2]])
    doc = coco_document(Task.KEYPOINTS, [("a.jpg", 100, 50, [label])], CLASSES, keypoints=2, schema=SCHEMA)
    assert [c["keypoints"] for c in doc["categories"]] == [["nose", "left_eye"]] * 2
    assert [c["skeleton"] for c in doc["categories"]] == [[[1, 2]]] * 2


def test_a_schema_for_another_number_of_points_is_not_used():
    doc = coco_document(Task.KEYPOINTS, [], CLASSES, keypoints=3, schema=SCHEMA)
    assert (
        doc["categories"][0]["keypoints"] == ["kp1", "kp2", "kp3"] and doc["categories"][0]["skeleton"] == []
    )


def test_without_a_schema_the_names_are_kp_and_the_skeleton_is_empty():
    doc = coco_document(Task.KEYPOINTS, [], CLASSES, keypoints=2)
    assert doc["categories"][0]["keypoints"] == ["kp1", "kp2"] and doc["categories"][0]["skeleton"] == []


COLOR = {"name": "color", "type": "choice", "options": ["red", "blue"], "default": "red", "classes": ["cat"]}
PARKED = {"name": "parked", "type": "bool", "default": False, "classes": []}


def _attributes_of(attributes, labels):
    doc = coco_document(Task.DETECTION, [("a.jpg", 100, 100, labels)], CLASSES, attributes=attributes)
    return [a.get("attributes") for a in doc["annotations"]]


def test_every_attribute_of_the_class_is_written_with_the_default_filled():
    box = [0.1, 0.1, 0.5, 0.5]
    labels = [
        Label("cat", bbox=box, attributes={"color": "blue"}),
        Label("cat", bbox=box),
        Label("dog", bbox=box, attributes={"parked": True}),
    ]
    assert _attributes_of([COLOR, PARKED], labels) == [
        {"color": "blue", "parked": False},
        {"color": "red", "parked": False},
        {"parked": True},  # color is only for cats
    ]


def test_a_class_without_attributes_gets_no_attributes_object():
    labels = [Label("dog", bbox=[0.1, 0.1, 0.5, 0.5])]
    assert _attributes_of([COLOR], labels) == [None]


def test_no_attributes_write_nothing():
    labels = [Label("cat", bbox=[0.1, 0.1, 0.5, 0.5], attributes={"color": "blue"})]
    assert _attributes_of(None, labels) == [None]
    assert _attributes_of([], labels) == [None]


def _decode(rle):
    height, width = rle["size"]
    flat = numpy.zeros(height * width, dtype=bool)
    at = 0
    for i, run in enumerate(rle["counts"]):
        flat[at : at + run] = i % 2 == 1
        at += run
    return flat.reshape((width, height)).T


def test_a_polygon_with_holes_is_a_run_length_of_its_pixels_and_one_without_stays_a_polygon():
    square = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    hole = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]
    labels = [Label("cat", polygons=[square], holes=[hole]), Label("cat", polygons=[square])]
    holed, plain = coco_document(Task.SEGMENTATION, [("a.jpg", 10, 10, labels)], ["cat"])["annotations"]
    mask = _decode(holed["segmentation"])
    assert holed["segmentation"]["size"] == [10, 10] and holed["iscrowd"] == 0
    assert mask[1:9, 1:9].sum() == 64 - 4 and not mask[4:6, 4:6].any() and mask.sum() == holed["area"] == 60
    assert holed["bbox"] == plain["bbox"]
    assert plain["segmentation"] == [[1.0, 1.0, 9.0, 1.0, 9.0, 9.0, 1.0, 9.0]] and plain["area"] == 64


def test_a_pose_is_exported_with_the_box_the_training_learns():
    """#4311: the COCO box of a pose holds its visible points, and one point still gives a box with area."""
    moved = Label("cat", bbox=[0.2, 0.2, 0.2, 0.2], keypoints=[[0.3, 0.3, 2], [0.5, 0.6, 2]])
    single = Label("cat", bbox=[0.5, 0.5, 0.0, 0.0], keypoints=[[0.5, 0.5, 2], [0.0, 0.0, 0]])
    doc = coco_document(Task.KEYPOINTS, [("a.jpg", 100, 100, [moved, single])], CLASSES, keypoints=2)
    first, second = doc["annotations"]
    assert first["bbox"] == pytest.approx([20, 20, 30, 40])
    assert second["bbox"] == pytest.approx([49, 49, 2, 2]) and second["area"] == pytest.approx(4)
