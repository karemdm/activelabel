"""The text of a YOLO export: label lines and data.yaml."""

import yaml
from ann_helpers import make_manifest, write

from activelabel.annotations import parse
from activelabel.exporting.yolo import class_numbers, data_yaml, label_lines, numbered_names, source_numbers
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.training.workers import yolo_lines

CLASSES = ["cat", "dog"]


def test_detection_line_is_class_centre_and_size():
    lines = label_lines(Task.DETECTION, [Label("dog", bbox=[0.1, 0.2, 0.4, 0.2])], CLASSES)
    assert lines == ["1 0.300000 0.300000 0.400000 0.200000"]


def test_a_background_image_has_no_lines():
    assert label_lines(Task.DETECTION, [], CLASSES) == []


def test_segmentation_writes_one_line_per_object_and_skips_small_rings():
    ring = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]
    label = Label("cat", polygons=[ring[:2], ring])
    assert label_lines(Task.SEGMENTATION, [label], CLASSES) == [
        "0 0.100000 0.100000 0.500000 0.100000 0.500000 0.500000"
    ]


def test_an_object_in_two_parts_is_one_line_and_comes_back_as_one_object(tmp_path):
    """#880: the rings are joined (cut between the closest points) and the import reads one object."""
    left = [[0.1, 0.1], [0.3, 0.1], [0.3, 0.3], [0.1, 0.3]]
    right = [[0.6, 0.1], [0.8, 0.1], [0.8, 0.3], [0.6, 0.3]]
    lines = label_lines(Task.SEGMENTATION, [Label("dog", polygons=[left, right])], CLASSES)
    assert lines == [
        "1 0.100000 0.100000 0.300000 0.100000 0.600000 0.100000 0.800000 0.100000 0.800000 0.300000"
        " 0.600000 0.300000 0.600000 0.100000 0.300000 0.100000 0.300000 0.300000 0.100000 0.300000"
    ]
    images = make_manifest(tmp_path / "p", ["a.png"]).all()
    files = [
        write(tmp_path / "files", "data.yaml", data_yaml({"train": "images"}, CLASSES)),
        write(tmp_path / "files", "labels/a.txt", lines[0] + "\n"),
    ]
    (objects,) = parse(files, "yolo", images).labels.values()
    assert [lb.label for lb in objects] == ["dog"] and len(
        objects[0].polygons or []
    ) == 2  # bridge cut (#4490)
    assert objects[0].polygons == [left, right] or {
        frozenset(map(tuple, r)) for r in objects[0].polygons
    } == {
        frozenset(map(tuple, left)),
        frozenset(map(tuple, right)),
    }


def test_keypoints_follow_the_box_with_their_visibility():
    label = Label("cat", bbox=[0.0, 0.0, 0.5, 0.5], keypoints=[[0.1, 0.2, 2], [0.3, 0.4, 1]])
    assert label_lines(Task.KEYPOINTS, [label], CLASSES) == [
        "0 0.250000 0.250000 0.500000 0.500000 0.100000 0.200000 2 0.300000 0.400000 1"
    ]
    assert label_lines(Task.KEYPOINTS, [Label("cat", bbox=[0, 0, 1, 1])], CLASSES) == []


def test_an_object_without_a_box_is_left_out_and_a_polygon_gives_its_box():
    assert label_lines(Task.DETECTION, [Label("cat")], CLASSES) == []
    poly = Label("cat", polygons=[[[0.2, 0.2], [0.6, 0.2], [0.6, 0.6]]])
    assert label_lines(Task.DETECTION, [poly], CLASSES) == ["0 0.400000 0.400000 0.400000 0.400000"]


def test_coordinates_stay_inside_the_image():
    line = label_lines(
        Task.SEGMENTATION, [Label("cat", polygons=[[[-0.1, 0.0], [1.2, 0.0], [1.0, 1.0]]])], CLASSES
    )
    assert line == ["0 0.000000 0.000000 1.000000 0.000000 1.000000 1.000000"]


def test_data_yaml_keeps_names_with_accents_and_spaces():
    text = data_yaml(
        {"train": "images/train", "val": ["images/a", "images/b"]}, ["gato preto", "cão"], keypoints=3
    )
    data = yaml.safe_load(text)
    assert data["path"] == "." and data["train"] == "images/train" and data["val"] == ["images/a", "images/b"]
    assert data["names"] == {0: "gato preto", 1: "cão"} and data["kpt_shape"] == [3, 3]
    assert "kpt_shape" not in yaml.safe_load(data_yaml({}, CLASSES))


def test_the_flip_idx_swaps_the_left_right_pairs_of_the_schema():
    schema = {"names": ["a", "b", "c", "d"], "flip_pairs": [[1, 2]], "skeleton": []}
    data = yaml.safe_load(data_yaml({}, CLASSES, keypoints=4, schema=schema))
    assert data["kpt_shape"] == [4, 3] and data["flip_idx"] == [0, 2, 1, 3]


def test_pairs_defined_as_none_write_the_identity_and_undefined_pairs_write_nothing():
    none = {"names": ["a", "b"], "flip_pairs": [], "skeleton": []}
    assert yaml.safe_load(data_yaml({}, CLASSES, keypoints=2, schema=none))["flip_idx"] == [0, 1]
    undefined = {"names": ["a", "b"], "flip_pairs": None, "skeleton": []}
    assert "flip_idx" not in yaml.safe_load(data_yaml({}, CLASSES, keypoints=2, schema=undefined))
    assert "flip_idx" not in yaml.safe_load(data_yaml({}, CLASSES, keypoints=2))


def test_a_schema_for_another_number_of_points_writes_no_flip_idx():
    schema = {"names": ["a", "b"], "flip_pairs": [[0, 1]], "skeleton": []}
    assert "flip_idx" not in yaml.safe_load(data_yaml({}, CLASSES, keypoints=3, schema=schema))
    assert "flip_idx" not in yaml.safe_load(data_yaml({}, CLASSES, schema=schema))


def test_a_polygon_with_holes_is_the_line_the_training_writes():
    """#2385: one implementation for the export and the YOLO worker; the hole stays in the line."""
    square = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    hole = [[0.4, 0.4], [0.6, 0.4], [0.5, 0.6]]
    (line,) = label_lines(Task.SEGMENTATION, [Label("dog", polygons=[square], holes=[hole])], CLASSES)
    worker = {"label": 1, "polygons": [square], "holes": [hole]}
    assert [line] == yolo_lines.label_lines([worker], "instance", 0)
    assert len(line.split()) == 1 + 2 * (len(square) + len(hole) + 2)  # the hole and the bridge to it


def test_pose_lines_take_the_number_of_points_of_the_version():
    pose = Label("cat", bbox=[0.0, 0.0, 0.5, 0.5], keypoints=[[0.1, 0.2, 2]])
    assert label_lines(Task.KEYPOINTS, [pose], CLASSES, keypoints=2) == []  # another number of points
    assert len(label_lines(Task.KEYPOINTS, [pose], CLASSES, keypoints=1)) == 1


def test_4284_a_class_keeps_its_number_in_the_yolo_source_and_a_new_one_comes_after():
    source = ["zebra", "apple", "mango", "kiwi"]
    classes = ["mango", "Zebra", "pear", "apple"]  # out of order, a case apart, one added later, kiwi unused
    assert source_numbers(classes, source) == [2, 0, 4, 1]
    assert numbered_names(classes, source) == ["Zebra", "apple", "mango", "kiwi", "pear"]
    lines = label_lines(Task.DETECTION, [Label("mango", bbox=[0.1, 0.2, 0.4, 0.2])], classes, source=source)
    assert lines[0].startswith("2 ")
    assert source_numbers(["a", "b"], ["b", "b", "a"]) == [2, 0]  # the first number of a name
    assert source_numbers(["a"], []) == [0]


def test_4284_without_a_source_classes_named_by_their_number_keep_it_else_the_position():
    assert class_numbers(["class_3", "class_0"]) == [3, 0]
    assert numbered_names(["class_3", "class_0"]) == ["class_0", "class_1", "class_2", "class_3"]
    assert class_numbers(["class_3", "cat"]) == [0, 1]
    assert class_numbers(["class_03"]) == [0]  # not a plain number: by position
    assert numbered_names(CLASSES) == CLASSES


def test_a_pose_is_exported_with_the_box_the_training_learns():
    """#4311: a point moved outside the stored box stays inside the exported box, as in the training."""
    pose = Label("cat", bbox=[0.2, 0.2, 0.2, 0.2], keypoints=[[0.3, 0.3, 2], [0.5, 0.6, 2]])
    fields = label_lines(Task.KEYPOINTS, [pose], CLASSES)[0].split()
    cx, cy, w, h = (float(v) for v in fields[1:5])
    assert cx - w / 2 <= 0.5 <= cx + w / 2 and cy - h / 2 <= 0.6 <= cy + h / 2


def test_a_pose_with_a_box_without_area_is_still_exported():
    """#4311: one visible point gives a flat box; the pose keeps a line with the annotator's least margin."""
    pose = Label("cat", bbox=[0.5, 0.5, 0.0, 0.0], keypoints=[[0.5, 0.5, 2], [0.0, 0.0, 0]])
    lines = label_lines(Task.KEYPOINTS, [pose], CLASSES)
    assert lines == ["0 0.500000 0.500000 0.020000 0.020000 0.500000 0.500000 2 0.000000 0.000000 0"]
