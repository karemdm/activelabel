"""shapes"""

import pytest
from cvat_remote_cases import attr_map

from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.cvat import merge
from activelabel.sync.cvat import shapes as cvat_shapes


# -- rotated rectangles (#359) ------------------------------------------------------------------------
def test_turned_rectangle_is_read_as_its_enclosing_box() -> None:
    shape = {"type": "rectangle", "points": [10, 10, 30, 20], "rotation": 90}
    label = cvat_shapes.shape_to_label(shape, "cat", 100, 100)
    assert label is not None and label.bbox == pytest.approx([0.15, 0.05, 0.1, 0.2])


# -- classes that differ only in case, renamed classes (#364) -----------------------------------------
def test_class_lookup_ignores_case_but_prefers_the_exact_name() -> None:
    ids = {"cat": 1, "Cat": 2, "dog": 3}
    assert cvat_shapes.class_id(ids, "Cat") == 2 and cvat_shapes.class_id(ids, "CAT") == 1
    assert cvat_shapes.class_id(ids, "bird") is None
    assert cvat_shapes.class_aliases(ids) == {1: 1, 2: 1, 3: 3}


# -- skeletons and shapes that are not converted (#365) -----------------------------------------------
def test_skeleton_parts_in_the_order_of_the_sublabels() -> None:
    rows = [
        {"id": 5, "name": "body", "type": "skeleton"},
        {"id": 9, "name": "tail", "parent_id": 5},
        {"id": 7, "name": "head", "parent_id": 5},
        {"id": 8, "name": "cat", "type": "any"},
    ]
    assert cvat_shapes.skeleton_parts(rows) == {5: [7, 9]}


def test_skeleton_parts_nested_in_the_skeleton_as_cvat_lists_them() -> None:
    rows = [
        {
            "id": 5,
            "name": "body",
            "type": "skeleton",
            "parent_id": None,
            "sublabels": [
                {"id": 9, "name": "tail", "type": "points", "has_parent": True},
                {"id": 7, "name": "head", "type": "points", "has_parent": True},
            ],
        },
        {"id": 8, "name": "cat", "type": "any", "parent_id": None, "sublabels": []},
    ]
    assert cvat_shapes.skeleton_parts(rows) == {5: [7, 9]}


def test_flat_labels_lists_each_nested_part_once_under_its_skeleton() -> None:
    nested = [{"id": 5, "name": "body", "type": "skeleton", "sublabels": [{"id": 7, "name": "head"}]}]
    flat = cvat_shapes.flat_labels(nested)
    assert [(r["id"], r.get("parent_id")) for r in flat] == [(5, None), (7, 5)]
    both = [*nested, {"id": 7, "name": "head", "parent_id": 5}]  # a server that lists the part as a row too
    assert [(r["id"], r.get("parent_id")) for r in cvat_shapes.flat_labels(both)] == [(5, None), (7, 5)]
    assert cvat_shapes.flat_labels([]) == []


def test_skeleton_to_label_and_back() -> None:
    shape = {
        "type": "skeleton",
        "label_id": 5,
        "points": [],
        "elements": [
            {"label_id": 9, "points": [50, 50], "occluded": True},
            {"label_id": 7, "points": [10, 20]},
        ],
    }
    label = cvat_shapes.shape_to_label(shape, "body", 100, 100, None, [7, 8, 9])
    assert label is not None and label.keypoints == [[0.1, 0.2, 2.0], [0.0, 0.0, 0.0], [0.5, 0.5, 1.0]]
    (made,), _ = cvat_shapes.labels_to_cvat([label], {"body": 5}, 0, 100, 100, None, {5: [7, 8, 9]})
    assert made["type"] == "skeleton" and made["points"] == []
    assert [(e["label_id"], e["outside"], e["occluded"]) for e in made["elements"]] == [
        (7, False, False),
        (8, True, False),
        (9, False, True),
    ]
    assert merge._same_shape(made, made, 100, 100)
    assert set(made["elements"][0]) <= set(cvat_shapes.ELEMENT_FIELDS)


def test_labels_and_tags_are_written_with_every_attribute_of_their_class() -> None:
    attrs = attr_map()
    box = Label("cat", bbox=[0.1, 0.1, 0.4, 0.3], attributes={"color": "blue", "size": 2.5})
    shapes, tags = cvat_shapes.labels_to_cvat([box, Label("cat")], {"cat": 3}, 0, 100, 100, attrs=attrs)
    assert shapes[0]["attributes"] == [
        {"spec_id": 31, "value": "blue"},
        {"spec_id": 32, "value": "false"},
        {"spec_id": 34, "value": "2.5"},
    ]
    assert tags[0]["attributes"] == [
        {"spec_id": 31, "value": "red"},
        {"spec_id": 32, "value": "false"},
        {"spec_id": 34, "value": "1"},
    ]
    rings = [[[0, 0], [1, 0], [1, 1]], [[0, 0], [0, 1], [1, 1]]]
    parts, _ = cvat_shapes.labels_to_cvat(
        [Label("cat", bbox=[0, 0, 1, 1], polygons=rings, attributes={"checked": True})],
        {"cat": 3},
        0,
        100,
        100,
        attrs=attrs,
    )
    assert [p["attributes"][1] for p in parts] == [{"spec_id": 32, "value": "true"}] * 2
    pose = Label(
        "cat", bbox=[0, 0, 1, 1], keypoints=[[0.1, 0.1, 2.0], [0.2, 0.2, 1.0]], attributes={"checked": True}
    )
    (kp,), _ = cvat_shapes.labels_to_cvat([pose], {"cat": 3}, 0, 100, 100, {3: 33}, attrs=attrs)
    assert kp["attributes"][0] == {"spec_id": 33, "value": "2,1"}  # the visibility first, then the values
    assert {"spec_id": 32, "value": "true"} in kp["attributes"]


def test_a_project_without_attributes_writes_no_attributes() -> None:
    labels = [Label("cat", bbox=[0, 0, 1, 1], attributes={"color": "blue"}), Label("cat")]
    shapes, tags = cvat_shapes.labels_to_cvat(labels, {"cat": 3}, 0, 100, 100)
    assert shapes[0]["attributes"] == [] and tags[0]["attributes"] == []


# -- polygons with holes go as masks (#1663) ----------------------------------------------------------
HOLED = Label(
    "cat",
    bbox=[0.2, 0.2, 0.6, 0.6],
    polygons=[[[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]],
    holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
)


def test_a_polygon_with_holes_is_one_mask_and_comes_back_with_its_holes() -> None:
    plain = Label("cat", bbox=HOLED.bbox, polygons=HOLED.polygons)
    (mask, polygon), _ = cvat_shapes.labels_to_cvat([HOLED, plain], {"cat": 4}, 0, 10, 10)
    assert (mask["type"], polygon["type"]) == ("mask", "polygon") and mask["points"][-4:] == [2, 2, 7, 7]
    assert cvat_shapes.seen_points(mask) == [2, 2, 8, 8]
    back = cvat_shapes.shape_to_label(mask, "cat", 10, 10)
    assert back is not None and back.bbox == pytest.approx([0.2, 0.2, 0.6, 0.6])
    assert back.polygons == [[[0.2, 0.2], [0.2, 0.8], [0.8, 0.8], [0.8, 0.2]]]
    assert back.holes == [[[0.4, 0.4], [0.4, 0.6], [0.6, 0.6], [0.6, 0.4]]]


def test_a_mask_without_holes_comes_back_as_a_plain_polygon() -> None:
    plain = Label("cat", polygons=HOLED.polygons, holes=[])
    shape = {"type": "mask", "points": [0, 36, 2, 2, 7, 7]}
    back = cvat_shapes.shape_to_label(shape, "cat", 10, 10)
    assert (
        back is not None
        and back.holes is None
        and back.polygons == [[[0.2, 0.2], [0.2, 0.8], [0.8, 0.8], [0.8, 0.2]]]
    )
    assert cvat_shapes.labels_to_cvat([plain], {"cat": 4}, 0, 10, 10)[0][0]["type"] == "polygon"
    assert cvat_shapes.shape_to_label({"type": "mask", "points": [4, 0, 0, 1, 1]}, "cat", 10, 10) is None


def test_masks_are_converted_and_matched_by_their_pixels() -> None:
    (mask,), _ = cvat_shapes.labels_to_cvat([HOLED], {"cat": 4}, 0, 10, 10)
    assert merge.not_converted_reason(mask, Task.SEGMENTATION, {}) is None
    assert merge._same_shape({**mask, "id": 3}, mask, 10, 10)  # noqa: SLF001
    moved = {**mask, "points": [*mask["points"][:-4], 3, 2, 8, 7]}
    assert not merge._same_shape(moved, mask, 10, 10)  # noqa: SLF001
