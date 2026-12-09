"""attributes"""

from typing import Any

import pytest
from cvat_remote_cases import (
    CAT_ROWS,
    CHECKED,
    COLOR,
    DOG_ROWS,
    NUMBER_VALUES,
    OWNER,
    SETTINGS,
    SIZE,
    FakeCvat,
    attr_map,
    cvat,  # noqa: F401  (pytest fixtures)
    pose,
    shape_with,
)

from activelabel.labels.attributes import AttributeSpec
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task
from activelabel.sync.cvat import attributes as cvat_attributes
from activelabel.sync.cvat import merge
from activelabel.sync.cvat import shapes as cvat_shapes
from activelabel.sync.cvat.remote import CvatRemote
from activelabel.workspace.projects import Project


# -- pose visibility (#363) ---------------------------------------------------------------------------
def test_visibility_of_a_points_shape() -> None:
    shape = {"type": "points", "points": [1, 1, 2, 2, 3, 3], "attributes": [{"spec_id": 5, "value": "2,1,2"}]}
    assert cvat_attributes.visibility_of(shape, 3, 5) == [2, 1, 2]
    assert cvat_attributes.visibility_of(shape, 3, None) == [2, 2, 2]  # the label has no such attribute
    assert cvat_attributes.visibility_of(shape, 2, 5) == [2, 2]  # a value for another number of points
    assert cvat_attributes.visibility_of({**shape, "occluded": True}, 3, 5) == [1, 1, 1]


def test_pose_visibility_goes_to_occluded_or_to_the_attribute() -> None:
    assert cvat_attributes._visibility_attrs(pose(1, 0, 1), 5) == (True, [])
    assert cvat_attributes._visibility_attrs(pose(2, 0, 2), 5) == (False, [])
    assert cvat_attributes._visibility_attrs(pose(2, 1, 0), 5) == (False, [{"spec_id": 5, "value": "2,1,0"}])
    (shape,), _ = cvat_shapes.labels_to_cvat([pose(2, 1, 0)], {"cat": 3}, 0, 100, 100, {3: 5})
    back = cvat_shapes.shape_to_label(shape, "cat", 100, 100, 5)
    assert back is not None and [k[2] for k in back.keypoints or []] == [2, 1, 0]


@pytest.mark.parametrize(
    ("spec", "expected"),
    [
        (COLOR, {"input_type": "select", "values": ["red", "blue"], "default_value": "red", "mutable": True}),
        (CHECKED, {"input_type": "checkbox", "values": ["false"], "default_value": "false", "mutable": True}),
        (
            AttributeSpec("on", "bool", default=True),
            {"input_type": "checkbox", "values": ["true"], "default_value": "true", "mutable": True},
        ),
        (OWNER, {"input_type": "text", "values": [""], "default_value": "", "mutable": False}),
        (
            AttributeSpec("note", "text", default="n/a"),
            {"input_type": "text", "values": ["n/a"], "default_value": "n/a", "mutable": True},
        ),
        (SIZE, {"input_type": "number", "values": NUMBER_VALUES, "default_value": "1", "mutable": True}),
        (
            AttributeSpec("ratio", "number", default=2.5),
            {"input_type": "number", "values": NUMBER_VALUES, "default_value": "2.5", "mutable": True},
        ),
    ],
)
def test_the_cvat_spec_of_a_project_attribute(spec: AttributeSpec, expected: dict[str, Any]) -> None:
    assert cvat_attributes.attribute_spec(spec) == {"name": spec.name, **expected}


def test_create_labels_carry_the_attributes_of_their_class(cvat: FakeCvat) -> None:
    mine = Project(
        id=7,
        name="Pets",
        description="",
        task=Task.DETECTION,
        classes=["cat", "dog"],
        attributes=[a.as_dict() for a in (COLOR, CHECKED, OWNER)],
    )
    CvatRemote().create(SETTINGS, mine)
    post = next(c for c in cvat.calls if c[0] == "POST" and c[1] == "/api/projects")
    cat, dog = post[2]["json"]["labels"]
    assert [a["name"] for a in cat["attributes"]] == ["color", "checked"]
    assert [a["name"] for a in dog["attributes"]] == ["checked", "owner"]
    assert cat["attributes"][0] == cvat_attributes.attribute_spec(COLOR)


def test_attribute_names_leave_out_the_visibility_sublabels_and_bad_names() -> None:
    rows = [
        CAT_ROWS,
        {"id": 5, "name": "x", "attributes": [{"id": 51, "name": "1bad"}, {"id": 52, "name": "label"}]},
        {"id": 6, "name": "part", "parent_id": 3, "attributes": [{"id": 61, "name": "inner"}]},
    ]
    assert cvat_attributes.attribute_names(rows) == {31: "color", 32: "checked", 34: "size"}


def test_the_values_of_a_shape_are_read_as_text_by_name() -> None:
    names = cvat_attributes.attribute_names([CAT_ROWS, DOG_ROWS])
    attributes = [
        {"spec_id": 31, "value": "blue"},
        {"spec_id": 32, "value": "true"},
        {"spec_id": 33, "value": "2,1"},  # the visibility of a pose: not an attribute
        {"spec_id": 99, "value": "?"},  # a spec of no known label
    ]
    assert cvat_attributes.read_attributes(attributes, names) == {"color": "blue", "checked": "true"}
    assert cvat_attributes.read_attributes([], names) is None
    assert cvat_attributes.read_attributes(attributes, None) is None
    shape = {"type": "rectangle", "points": [10, 10, 50, 40], "attributes": attributes}
    label = cvat_shapes.shape_to_label(shape, "cat", 100, 100, None, None, names)
    assert label is not None and label.attributes == {"color": "blue", "checked": "true"}
    plain = cvat_shapes.shape_to_label(shape, "cat", 100, 100)
    assert plain is not None and plain.attributes is None  # without the names nothing is read


def test_the_attribute_map_finds_specs_by_name_ignoring_case_and_fills_defaults() -> None:
    rows = [{**CAT_ROWS, "attributes": [{"id": 31, "name": "Color", "mutable": False}]}]
    attrs = cvat_attributes.AttributeMap.build(rows, [COLOR, CHECKED])
    assert attrs.refs == {3: {"color": cvat_attributes.AttrRef(31, False)}}  # `checked` is not on the label
    full = attr_map()
    assert full.refs[3] == {
        "color": cvat_attributes.AttrRef(31, True),
        "checked": cvat_attributes.AttrRef(32, True),
        "size": cvat_attributes.AttrRef(34, False),
    }
    assert full.refs[4] == {"owner": cvat_attributes.AttrRef(41, False)}
    assert full.effective(3, [{"spec_id": 31, "value": "blue"}, {"spec_id": 34, "value": "2.5"}]) == {
        "color": "blue",
        "checked": False,
        "size": 2.5,
    }
    assert full.effective(3, [{"spec_id": 31, "value": "green"}]) == {  # not an option: the default
        "color": "red",
        "checked": False,
        "size": 1.0,
    }
    assert full.effective(3, [], mutable=False) == {"size": 1.0}


def test_the_values_move_to_the_spec_ids_of_a_label_that_differs_only_in_case() -> None:
    rows = [
        {"id": 3, "name": "cat", "attributes": [{"id": 31, "name": "color", "mutable": True}]},
        {"id": 8, "name": "Cat", "attributes": [{"id": 81, "name": "color", "mutable": True}]},
    ]
    attrs = cvat_attributes.AttributeMap.build(rows, [COLOR])
    new = [{"spec_id": 31, "value": "blue"}]
    assert attrs.retarget(new, 3, 8) == [{"spec_id": 81, "value": "blue"}]
    assert attrs.merged(8, [{"spec_id": 81, "value": "red"}, {"spec_id": 7, "value": "x"}], 3, new) == [
        {"spec_id": 7, "value": "x"},
        {"spec_id": 81, "value": "blue"},
    ]


def test_a_value_changed_on_a_shape_that_did_not_move_is_still_an_update() -> None:
    attrs = attr_map()
    old = shape_with((31, "red"), id=4)
    label = Label("cat", bbox=[0.1, 0.1, 0.4, 0.3], attributes={"color": "blue"})
    shapes, _ = merge._merge_frame(
        [old], [], [label], {"cat": 3}, 0, (100, 100), Task.DETECTION, None, None, attrs
    )
    assert shapes[0] is not old and shapes[0]["id"] == 4 and shapes[0]["points"] == old["points"]


def test_split_and_keyframe_attributes() -> None:
    attrs = attr_map()
    given = [{"spec_id": 31, "value": "blue"}, {"spec_id": 34, "value": "2"}, {"spec_id": 33, "value": "x"}]
    fixed, rest = attrs.split(3, given)
    assert fixed == [{"spec_id": 34, "value": "2"}]
    assert rest == [{"spec_id": 31, "value": "blue"}, {"spec_id": 33, "value": "x"}]
    shown = [
        {"spec_id": 31, "value": "red"},
        {"spec_id": 33, "value": "old"},
        {"spec_id": 99, "value": "keep"},
    ]
    assert attrs.keyframe(3, [{"spec_id": 31, "value": "blue"}], shown, 33) == [
        {"spec_id": 99, "value": "keep"},
        {"spec_id": 31, "value": "blue"},
    ]
