"""merge"""

import pytest
from cvat_remote_cases import attr_map, shape_with

from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.cvat import merge


@pytest.mark.parametrize(
    ("task", "label", "kept_type"),
    [
        (
            Task.SEGMENTATION,
            Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], polygons=[[[0.1, 0.1], [0.3, 0.1], [0.3, 0.3]]]),
            "rectangle",
        ),
        (Task.KEYPOINTS, Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], keypoints=[[0.2, 0.2, 2]]), "rectangle"),
    ],
)
def test_push_keeps_shapes_the_project_cannot_see(task, label, kept_type):
    """A shape of a known class but of a type this project does not read stays in CVAT."""
    ids = {"cat": 7}
    unseen = {
        "rectangle": {"type": "rectangle", "label_id": 7, "frame": 0, "points": [10, 10, 30, 30]},
        "points": {"type": "points", "label_id": 7, "frame": 0, "points": [5, 5]},
    }[kept_type]
    shapes, _ = merge.merge_frame([unseen], [], [label], ids, 0, (100, 100), task)
    assert unseen in shapes and len(shapes) == 2
    removed, _ = merge.merge_frame([unseen], [], [], ids, 0, (100, 100), task)
    assert removed == [unseen]  # nothing written for this frame: the unseen shape is still not removed


def test_push_still_removes_a_deleted_box():
    old = {"type": "rectangle", "label_id": 7, "frame": 0, "points": [10, 10, 30, 30]}
    shapes, _ = merge.merge_frame([old], [], [], {"cat": 7}, 0, (100, 100), Task.DETECTION)
    assert shapes == []


def test_overlap_needs_the_same_class_and_type() -> None:
    a = {"type": "rectangle", "label_id": 1, "points": [0, 0, 10, 10]}
    assert merge._overlap(a, {**a, "points": [1, 0, 11, 10]}) > 0.8
    assert merge._overlap(a, {**a, "label_id": 2}) == 0
    assert merge._overlap(a, {**a, "type": "polygon"}) == 0
    assert merge._overlap(a, {**a, "points": [50, 50, 60, 60]}) == 0
    point = {"type": "points", "label_id": 1, "points": [5, 5]}
    assert merge._overlap(point, point) == 1  # one point still has an area (one pixel around it)


def test_add_delta_sorts_objects_into_actions() -> None:
    kept, moved, gone = ({"id": n, "points": [n]} for n in (1, 2, 3))
    patch = merge.empty_patch()
    merge.add_delta(patch, "shapes", [kept, moved, gone], [kept, {**moved, "points": [9]}, {"points": [7]}])
    assert patch["update"]["shapes"] == [{"id": 2, "points": [9]}]
    assert patch["create"]["shapes"] == [{"points": [7]}]
    assert patch["delete"]["shapes"] == [gone]


def test_edited_turned_rectangle_moves_with_its_turn_or_becomes_the_new_box() -> None:
    old = {"id": 3, "type": "rectangle", "label_id": 1, "points": [10, 10, 30, 20], "rotation": 90}
    moved = merge._edited(old, {"points": [20, 5, 30, 25]}, 100, 100)  # the enclosing box, 5 px right
    assert moved["points"] == pytest.approx([15, 10, 35, 20]) and moved["rotation"] == 90 and moved["id"] == 3
    resized = merge._edited(old, {"points": [15, 5, 45, 25]}, 100, 100)
    assert resized["points"] == [15, 5, 45, 25] and resized["rotation"] == 0 and resized["id"] == 3


def test_a_visibility_change_alone_is_an_edit() -> None:
    old = {
        "id": 9,
        "type": "points",
        "label_id": 3,
        "points": [10, 10, 20, 20],
        "occluded": False,
        "attributes": [],
    }
    new = {**old, "attributes": [{"spec_id": 5, "value": "2,1"}]}
    assert not merge._same_shape(old, new, 100, 100, 5)
    edited = merge._edited({**old, "attributes": [{"spec_id": 1, "value": "x"}]}, new, 100, 100, 5)
    assert edited["id"] == 9 and edited["attributes"] == [
        {"spec_id": 1, "value": "x"},
        {"spec_id": 5, "value": "2,1"},
    ]


@pytest.mark.parametrize(
    ("shape", "task", "why"),
    [
        ({"type": "ellipse"}, Task.DETECTION, "ellipse"),
        ({"type": "mask"}, Task.SEGMENTATION, "mask"),
        ({"type": "skeleton", "label_id": 5}, Task.KEYPOINTS, None),
        ({"type": "skeleton", "label_id": 5}, Task.DETECTION, "skeleton"),
        ({"type": "rectangle", "rotation": 30}, Task.DETECTION, "rotated_rectangle"),
        ({"type": "rectangle", "rotation": 0}, Task.DETECTION, None),
    ],
)
def test_not_converted_names_what_the_project_cannot_see(shape, task, why) -> None:
    assert merge.not_converted_reason(shape, task, {5: [7]}) == why


def test_a_shape_with_other_attribute_values_is_not_the_same_shape() -> None:
    attrs = attr_map()
    new = shape_with((31, "blue"), (32, "false"), (34, "1"), id=None)
    assert not merge._same_shape(shape_with((31, "red")), new, 100, 100, attrs=attrs)
    assert merge._same_shape(shape_with((31, "blue")), new, 100, 100, attrs=attrs)  # defaults are implied
    assert merge._same_shape(shape_with((31, "blue"), (34, "1.0")), new, 100, 100, attrs=attrs)
    assert merge._same_shape(shape_with((31, "red")), new, 100, 100)  # without a map values do not count


def test_an_edit_sets_the_project_values_and_keeps_the_other_attributes() -> None:
    attrs = attr_map()
    old = shape_with((31, "red"), (33, "2,1"), (99, "keep"), occluded=True)
    new = shape_with((31, "blue"), (32, "true"), (34, "1"), id=None)
    edited = merge._edited(old, new, 100, 100, None, attrs)
    assert edited["id"] == 9 and edited["occluded"] is True
    assert edited["attributes"] == [
        {"spec_id": 33, "value": "2,1"},  # the visibility of a pose and unknown attributes stay
        {"spec_id": 99, "value": "keep"},
        {"spec_id": 31, "value": "blue"},
        {"spec_id": 32, "value": "true"},
        {"spec_id": 34, "value": "1"},
    ]
    assert merge._edited(old, new, 100, 100)["attributes"] == old["attributes"]  # no map: untouched


def test_merge_frame_updates_a_shape_whose_values_changed_and_keeps_the_others_as_they_are() -> None:
    attrs = attr_map()
    same = shape_with((31, "red"), id=1)
    other = {**shape_with((31, "red"), id=2), "points": [60, 60, 90, 90]}
    label = Label("cat", bbox=[0.6, 0.6, 0.3, 0.3], attributes={"color": "blue"})
    keep = Label("cat", bbox=[0.1, 0.1, 0.4, 0.3])
    shapes, _ = merge.merge_frame(
        [same, other], [], [keep, label], {"cat": 3}, 0, (100, 100), Task.DETECTION, None, None, attrs
    )
    assert shapes[0] is same  # unchanged: the very same object, so it is not sent
    assert shapes[1]["id"] == 2 and {"spec_id": 31, "value": "blue"} in shapes[1]["attributes"]
    patch = merge.empty_patch()
    merge.add_delta(patch, "shapes", [same, other], shapes)
    assert [s["id"] for s in patch["update"]["shapes"]] == [2] and not patch["create"]["shapes"]
    assert not patch["delete"]["shapes"]


def test_a_classification_tag_takes_the_new_values_and_keeps_its_id() -> None:
    attrs = attr_map()
    old = {"id": 5, "frame": 0, "label_id": 3, "attributes": [{"spec_id": 31, "value": "red"}]}
    label = Label("cat", attributes={"color": "blue"})
    _, tags = merge.merge_frame(
        [], [old], [label], {"cat": 3}, 0, (100, 100), Task.CLASSIFICATION, None, None, attrs
    )
    assert tags[0]["id"] == 5 and {"spec_id": 31, "value": "blue"} in tags[0]["attributes"]
    _, again = merge.merge_frame(
        [], [tags[0]], [label], {"cat": 3}, 0, (100, 100), Task.CLASSIFICATION, None, None, attrs
    )
    assert again[0] is tags[0]


def test_the_visibility_attribute_is_never_a_project_value() -> None:
    attrs = attr_map()
    old = {
        "id": 9,
        "type": "points",
        "label_id": 3,
        "points": [10, 10, 20, 20],
        "occluded": False,
        "attributes": [{"spec_id": 33, "value": "2,1"}, {"spec_id": 31, "value": "red"}],
    }
    blue = [{"spec_id": 33, "value": "2,1"}, {"spec_id": 31, "value": "blue"}]
    new = {**old, "id": None, "attributes": blue}
    assert not merge._same_shape(old, new, 100, 100, 33, None, attrs)
    edited = merge._edited(old, new, 100, 100, 33, attrs)
    assert [a for a in edited["attributes"] if a["spec_id"] == 33] == [{"spec_id": 33, "value": "2,1"}]
    other_visibility = [{"spec_id": 33, "value": "2,2"}, {"spec_id": 31, "value": "red"}]
    assert not attrs.differs(3, old["attributes"], 3, other_visibility)  # the visibility is not compared here


def test_a_class_of_a_named_pose_is_a_skeleton_of_its_points():
    pose = {"names": ["head", "tail"], "skeleton": [[0, 1]]}
    made = merge.label_payload("cat", None, pose)
    assert made["type"] == "skeleton" and [s["name"] for s in made["sublabels"]] == ["head", "tail"]
    assert {s["type"] for s in made["sublabels"]} == {"points"} and 'data-node-from="1"' in made["svg"]
    assert (
        merge.label_payload("cat", None, {"names": []})["type"] == "any" == merge.label_payload("cat")["type"]
    )
