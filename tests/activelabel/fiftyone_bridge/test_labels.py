from types import SimpleNamespace

import fiftyone as fo
import numpy as np
import pytest
from fiftyone import core  # noqa: F401

from activelabel.annotations.links import label_hash
from activelabel.fiftyone_bridge.fields import _ground_truth
from activelabel.fiftyone_bridge.labels import (
    HOLES_ATTRIBUTE,
    MODEL_ATTRIBUTE,
    _attributes,
    fingerprint,
    labels_and_notes,
    labels_fingerprint,
    labels_from_fo,
)
from activelabel.labels.geometry import pose_box
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


def test_classification_and_classifications():
    assert [x.label for x in labels_from_fo(fo.Classification(label="cat"), Task.CLASSIFICATION)] == ["cat"]
    many = fo.Classifications(classifications=[fo.Classification(label="a"), fo.Classification(label="b")])
    assert [x.label for x in labels_from_fo(many, Task.CLASSIFICATION)] == ["a"]
    assert labels_from_fo(None, Task.CLASSIFICATION) == []
    assert labels_from_fo(fo.Classifications(), Task.CLASSIFICATION) == []


def test_detections_round_and_mask_note():
    dets = fo.Detections(
        detections=[
            fo.Detection(label="cat", bounding_box=[0.1234567891, 0.2, 0.3, 0.4]),
            fo.Detection(label="dog", bounding_box=[0, 0, 0.5, 0.5], mask=np.ones((2, 2), dtype=bool)),
        ]
    )
    labels, notes = labels_and_notes(dets, Task.SEGMENTATION)
    assert labels[0].bbox == [0.123457, 0.2, 0.3, 0.4]
    assert [x.label for x in labels] == ["cat", "dog"] and notes == {"mask_only": 1}


def test_polylines_to_polygons_with_bbox():
    poly = fo.Polyline(label="a", points=[[(0.1, 0.2), (0.5, 0.2), (0.5, 0.6)]], filled=True, closed=True)
    (label,) = labels_from_fo(fo.Polylines(polylines=[poly]), Task.SEGMENTATION)
    assert label.polygons == [[[0.1, 0.2], [0.5, 0.2], [0.5, 0.6]]]
    assert label.bbox == [0.1, 0.2, 0.4, 0.4]


def test_keypoints_nan_is_not_visible():
    nan = float("nan")
    kp = fo.Keypoint(label="p", points=[(0.2, 0.3), (nan, nan), (0.6, 0.7)])
    (label,) = labels_from_fo(fo.Keypoints(keypoints=[kp]), Task.KEYPOINTS)
    assert label.keypoints == [[0.2, 0.3, 2.0], [0.0, 0.0, 0.0], [0.6, 0.7, 2.0]]
    # no box kept: the points' box with 10% on each side (#3444)
    assert label.bbox == [0.16, 0.26, 0.48, 0.48]


def test_unsupported_type():
    with pytest.raises(ValueError):
        labels_from_fo(fo.Segmentation(), Task.DETECTION)


def test_track_is_the_fiftyone_index():
    dets = fo.Detections(
        detections=[
            fo.Detection(label="a", bounding_box=[0, 0, 1, 1], index=3),
            fo.Detection(label="b", bounding_box=[0, 0, 1, 1]),
        ]
    )
    assert [x.track for x in labels_from_fo(dets, Task.DETECTION)] == [3, None]
    poly = fo.Polyline(label="a", points=[[(0.1, 0.2), (0.5, 0.2), (0.5, 0.6)]], index=4, filled=True)
    assert labels_from_fo(fo.Polylines(polylines=[poly]), Task.SEGMENTATION)[0].track == 4
    kp = fo.Keypoint(label="p", points=[(0.2, 0.3)], index=5)
    assert labels_from_fo(fo.Keypoints(keypoints=[kp]), Task.KEYPOINTS)[0].track == 5


def test_track_round_trip_through_fiftyone():
    labels = [Label("a", bbox=[0.1, 0.1, 0.2, 0.2], track=9)]
    back = labels_from_fo(_ground_truth(Task.DETECTION, labels), Task.DETECTION)
    assert back[0].track == 9


def test_keypoint_visibility_and_pose_box_survive_a_round_trip():
    pose = Label(
        "person",
        bbox=[0.1, 0.1, 0.6, 0.8],  # the pose box is larger than the points
        keypoints=[[0.2, 0.3, 2], [0.4, 0.5, 1], [0.0, 0.0, 0], [0.5, 0.6, 2]],
    )
    sent = _ground_truth(Task.KEYPOINTS, [pose])
    (back,) = labels_from_fo(sent, Task.KEYPOINTS)
    assert [p[2] for p in back.keypoints] == [2.0, 1.0, 0.0, 2.0]  # the occluded point stays occluded
    assert back.bbox == pose.bbox

    sent.keypoints[0].points[3] = (0.95, 0.95)  # an edit moves a point outside the old box
    (moved,) = labels_from_fo(sent, Task.KEYPOINTS)
    # the box follows the points again, with its margin (#3444)
    assert moved.bbox == [0.125, 0.235, 0.875, 0.765]
    assert moved.bbox == pose_box(moved.keypoints)
    pose.box_fixed = True  # a box adjusted by hand stays so while it holds the points (#3373)
    (fixed,) = labels_from_fo(_ground_truth(Task.KEYPOINTS, [pose]), Task.KEYPOINTS)
    assert fixed.box_fixed is True and fixed.bbox == pose.bbox
    assert moved.box_fixed is None
    plain = fo.Keypoints(keypoints=[fo.Keypoint(label="p", points=[(0.2, 0.3)])])  # older datasets
    assert labels_from_fo(plain, Task.KEYPOINTS)[0].keypoints == [[0.2, 0.3, 2.0]]


def test_fingerprint_ignores_float_noise_and_scores_but_not_edits():
    written = _ground_truth(Task.DETECTION, [Label("cat", bbox=[0.1, 0.2, 0.3, 0.4])])
    same = fo.Detections(
        detections=[fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.3, 0.4000001], confidence=0.5)]
    )
    moved = fo.Detections(detections=[fo.Detection(label="cat", bounding_box=[0.15, 0.2, 0.3, 0.4])])
    renamed = fo.Detections(detections=[fo.Detection(label="dog", bounding_box=[0.1, 0.2, 0.3, 0.4])])
    assert fingerprint(written, Task.DETECTION) == fingerprint(same, Task.DETECTION)
    assert fingerprint(written, Task.DETECTION) != fingerprint(moved, Task.DETECTION)
    assert fingerprint(written, Task.DETECTION) != fingerprint(renamed, Task.DETECTION)
    assert fingerprint(None, Task.DETECTION) == fingerprint(fo.Detections(), Task.DETECTION)


def test_polyline_with_the_apps_defaults_is_a_polygon():
    """#457: the App makes new polylines closed=False, filled=False; with 3 points it is a polygon."""
    drawn = fo.Polyline(label="a", points=[[(0.1, 0.1), (0.5, 0.1), (0.5, 0.5)]], closed=False, filled=False)
    labels, notes = labels_and_notes(fo.Polylines(polylines=[drawn]), Task.SEGMENTATION)
    assert [(lb.label, lb.polygons) for lb in labels] == [("a", [[[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]])]
    assert notes == {}


def test_open_line_without_a_polygon_ring_is_left_out_and_noted():
    line = fo.Polyline(label="a", points=[[(0.1, 0.1), (0.5, 0.1)]], closed=False, filled=False)
    closed = fo.Polyline(label="a", points=[[(0.1, 0.1), (0.5, 0.1), (0.5, 0.5)]], closed=True)
    labels, notes = labels_and_notes(fo.Polylines(polylines=[line, closed]), Task.SEGMENTATION)
    assert len(labels) == 1 and notes == {"open_polyline": 1}


def test_ring_of_fewer_than_three_points_is_left_out_and_noted():
    short = fo.Polyline(label="a", points=[[(0.2, 0.2), (0.5, 0.5)]], filled=True)
    mixed = fo.Polyline(label="b", points=[[(0.1, 0.1), (0.2, 0.1), (0.2, 0.2)], [(0.5, 0.5)]], filled=True)
    labels, notes = labels_and_notes(fo.Polylines(polylines=[short, mixed]), Task.SEGMENTATION)
    assert [(lb.label, len(lb.polygons or [])) for lb in labels] == [("b", 1)]
    assert notes == {"polygon_too_few_points": 2}


def test_regression_values_are_read_from_a_dict_and_missing_ones_left_out():
    found = labels_from_fo({"age": 31, "height": float("nan"), "weight": None}, Task.REGRESSION)
    assert found == [Label("age", value=31.0)]
    assert fingerprint({"age": 31.0}, Task.REGRESSION) != fingerprint({"age": 32.0}, Task.REGRESSION)


def test_labels_carry_their_tags_in_every_field_type():
    (cls,) = labels_from_fo(fo.Classification(label="cat", tags=["check"]), Task.CLASSIFICATION)
    assert cls.tags == ["check"]
    many = fo.Classifications(classifications=[fo.Classification(label="a", tags=["x", "x", " "])])
    assert labels_from_fo(many, Task.CLASSIFICATION)[0].tags == ["x"]
    det = fo.Detection(label="cat", bounding_box=[0, 0, 0.5, 0.5], tags=["b", "a"])
    assert labels_from_fo(fo.Detections(detections=[det]), Task.DETECTION)[0].tags == ["b", "a"]
    poly = fo.Polyline(label="a", points=[[(0.1, 0.2), (0.5, 0.2), (0.5, 0.6)]], filled=True, tags=["t"])
    assert labels_from_fo(fo.Polylines(polylines=[poly]), Task.SEGMENTATION)[0].tags == ["t"]
    kp = fo.Keypoint(label="p", points=[(0.2, 0.3)], tags=["k"])
    assert labels_from_fo(fo.Keypoints(keypoints=[kp]), Task.KEYPOINTS)[0].tags == ["k"]


def test_a_label_without_tags_has_none():
    det = fo.Detections(detections=[fo.Detection(label="cat", bounding_box=[0, 0, 0.5, 0.5])])
    assert labels_from_fo(det, Task.DETECTION)[0].tags is None
    assert labels_from_fo(fo.Classification(label="cat"), Task.CLASSIFICATION)[0].tags is None


def test_label_tags_round_trip_through_fiftyone():
    labels = [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], tags=["check"]), Label("dog", bbox=[0, 0, 0.5, 0.5])]
    assert labels_from_fo(_ground_truth(Task.DETECTION, labels), Task.DETECTION) == labels
    assert labels_from_fo(_ground_truth(Task.CLASSIFICATION, [Label("a", tags=["t"])]), Task.CLASSIFICATION)[
        0
    ].tags == ["t"]


def test_fingerprint_without_tags_is_the_label_hash_and_tags_change_it():
    plain = fo.Detections(detections=[fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.3, 0.4])])
    tagged = fo.Detections(
        detections=[fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.3, 0.4], tags=["check"])]
    )
    other = fo.Detections(
        detections=[fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.3, 0.4], tags=["hard"])]
    )
    assert fingerprint(plain, Task.DETECTION) == label_hash(labels_from_fo(plain, Task.DETECTION))
    assert fingerprint(tagged, Task.DETECTION) != fingerprint(plain, Task.DETECTION)
    assert fingerprint(tagged, Task.DETECTION) != fingerprint(other, Task.DETECTION)
    again = fo.Detections(
        detections=[fo.Detection(label="cat", bounding_box=[0.1, 0.2, 0.3, 0.4], tags=["check"])]
    )
    assert fingerprint(tagged, Task.DETECTION) == fingerprint(again, Task.DETECTION)


def test_ids_are_filled_in_read_order_and_skipped_labels_give_none():
    dets = fo.Detections(
        detections=[
            fo.Detection(label="a", bounding_box=[0.1, 0.1, 0.2, 0.2]),
            fo.Detection(label="", bounding_box=[0.1, 0.1, 0.2, 0.2]),
            fo.Detection(label="c", bounding_box=[0.5, 0.5, 0.2, 0.2]),
        ]
    )
    ids: list[str] = []
    labels, _ = labels_and_notes(dets, Task.DETECTION, ids)
    assert [x.label for x in labels] == ["a", "c"]
    assert ids == [dets.detections[0].id, dets.detections[2].id]
    assert labels_and_notes(dets, Task.DETECTION)[0] == labels  # ids are optional


def test_ids_of_polylines_and_keypoints():
    ring = [[(0.1, 0.2), (0.5, 0.2), (0.5, 0.6)]]
    polys = fo.Polylines(
        polylines=[
            fo.Polyline(label="a", points=[[(0.1, 0.1), (0.2, 0.2)]], closed=False),
            fo.Polyline(label="b", points=ring, filled=True, closed=True),
        ]
    )
    ids: list[str] = []
    labels, _ = labels_and_notes(polys, Task.SEGMENTATION, ids)
    assert [x.label for x in labels] == ["b"] and ids == [polys.polylines[1].id]
    kps = fo.Keypoints(keypoints=[fo.Keypoint(label="p", points=[(0.1, 0.1), (0.2, 0.2)])])
    ids = []
    labels, _ = labels_and_notes(kps, Task.KEYPOINTS, ids)
    assert len(labels) == 1 and ids == [kps.keypoints[0].id]


def test_no_ids_for_a_classification():
    ids: list[str] = []
    labels, _ = labels_and_notes(fo.Classification(label="cat"), Task.CLASSIFICATION, ids)
    assert [x.label for x in labels] == ["cat"] and ids == []


# -- pre-annotations (#701) -------------------------------------------------------------
def test_the_prediction_field_is_read_with_score_and_model():
    pre = [
        Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], score=0.87, model="m2"),
        Label("dog", bbox=[0.5, 0.5, 0.2, 0.2], score=0.4),
    ]
    value = _ground_truth(Task.DETECTION, pre)
    assert getattr(value.detections[0], MODEL_ATTRIBUTE) == "m2"
    read, _ = labels_and_notes(value, Task.DETECTION, scored=True)
    assert [(x.score, x.model) for x in read] == [(pytest.approx(0.87), "m2"), (pytest.approx(0.4), None)]
    plain, _ = labels_and_notes(value, Task.DETECTION)  # ground_truth: reviewed labels, no score
    assert [(x.score, x.model) for x in plain] == [(None, None), (None, None)]


@pytest.mark.parametrize(
    ("task", "label"),
    [
        (Task.CLASSIFICATION, Label("cat", score=0.9, model="m1")),
        (
            Task.SEGMENTATION,
            Label(
                "cat",
                bbox=[0.1, 0.1, 0.4, 0.4],
                polygons=[[[0.1, 0.1], [0.5, 0.1], [0.3, 0.5]]],
                score=0.9,
                model="m1",
            ),
        ),
        (
            Task.KEYPOINTS,
            Label(
                "cat",
                bbox=[0.1, 0.1, 0.4, 0.4],
                keypoints=[[0.2, 0.2, 2.0], [0.3, 0.3, 2.0]],
                score=0.9,
                model="m1",
            ),
        ),
    ],
)
def test_every_kind_of_prediction_keeps_score_and_model(task, label):
    (read,) = labels_from_fo(_ground_truth(task, [label]), task) or [None]
    assert read.score is None
    (scored,), _ = labels_and_notes(_ground_truth(task, [label]), task, scored=True)
    assert (scored.score, scored.model) == (pytest.approx(0.9), "m1")


def test_a_prediction_without_confidence_reads_as_no_score():
    value = fo.Detections(detections=[fo.Detection(label="cat", bounding_box=[0.1, 0.1, 0.2, 0.2])])
    (read,), _ = labels_and_notes(value, Task.DETECTION, scored=True)
    assert (read.score, read.model) == (None, None)


def test_labels_fingerprint_is_the_old_one_without_predictions_and_covers_them_otherwise():
    truth = _ground_truth(Task.DETECTION, [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])])
    pre = _ground_truth(Task.DETECTION, [Label("dog", bbox=[0.5, 0.5, 0.2, 0.2], score=0.7, model="m1")])
    assert labels_fingerprint(truth, None, Task.DETECTION) == fingerprint(truth, Task.DETECTION)
    assert labels_fingerprint(truth, fo.Detections(), Task.DETECTION) == fingerprint(truth, Task.DETECTION)
    both = labels_fingerprint(truth, pre, Task.DETECTION)
    assert both != fingerprint(truth, Task.DETECTION)
    pre.detections[0].bounding_box = [0.6, 0.5, 0.2, 0.2]  # a pre-annotation moved in the App
    assert labels_fingerprint(truth, pre, Task.DETECTION) != both
    pre.detections[0].bounding_box = [0.5, 0.5, 0.2, 0.2]
    pre.detections[0].confidence = 0.1  # the score alone is not an edit
    assert labels_fingerprint(truth, pre, Task.DETECTION) == both


def test_attributes_are_read_from_the_fields_of_a_label_that_can_be_project_attributes():
    """#702: stand-ins with ``field_names`` and plain ones (their own attributes) are both read."""
    names = ["label", "color", "age", "ok", "confidence", "index", "tags", "box", "empty", "nan", "bad name"]
    fields = SimpleNamespace(
        label="cat",
        color="red",
        age=3,
        ok=False,
        confidence=0.9,
        index=4,
        tags=["x"],
        box=[0, 0, 1, 1],
        empty=None,
        nan=float("nan"),
        field_names=names,
    )
    setattr(fields, "bad name", "x")
    assert _attributes(fields) == {"color": "red", "age": 3.0, "ok": False}
    assert isinstance(_attributes(fields)["age"], float) and _attributes(fields)["ok"] is False
    plain = SimpleNamespace(
        label="cat", size=2.5, activelabel_model="m1", visibility=[2], closed=True, filled=True
    )
    assert _attributes(plain) == {"size": 2.5}
    assert _attributes(SimpleNamespace(label="cat", confidence=0.5, tags=[], empty=None)) is None


def test_the_other_fields_of_a_real_label_are_its_attribute_values():
    det = fo.Detection(label="cat", bounding_box=[0.1, 0.1, 0.2, 0.2], confidence=0.8, index=3, tags=["t"])
    assert _attributes(det) is None
    det.color = "red"
    det["age"] = 2
    det["ok"] = True
    det["missing"] = float("nan")
    assert _attributes(det) == {"color": "red", "age": 2.0, "ok": True}
    (read,) = labels_from_fo(fo.Detections(detections=[det]), Task.DETECTION)
    assert read.attributes == {"color": "red", "age": 2.0, "ok": True} and read.tags == ["t"]
    assert read.track == 3


@pytest.mark.parametrize(
    ("task", "label"),
    [
        (Task.CLASSIFICATION, Label("cat")),
        (Task.DETECTION, Label("cat", bbox=[0.1, 0.1, 0.4, 0.4])),
        (
            Task.SEGMENTATION,
            Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], polygons=[[[0.1, 0.1], [0.5, 0.1], [0.3, 0.5]]]),
        ),
        (
            Task.KEYPOINTS,
            Label("cat", bbox=[0.1, 0.1, 0.4, 0.4], keypoints=[[0.2, 0.2, 2.0], [0.3, 0.3, 2.0]]),
        ),
    ],
)
def test_every_kind_of_label_keeps_its_attribute_values_through_fiftyone(task, label):
    values = {"color": "red", "age": 3.0, "ok": True}
    with_values = Label(**{**label.__dict__, "attributes": values})
    value = _ground_truth(task, [with_values])
    (read,) = labels_from_fo(value, task)
    assert read.attributes == values
    (plain,) = labels_from_fo(_ground_truth(task, [label]), task)
    assert plain.attributes is None


def test_the_fingerprint_of_labels_without_attributes_is_the_old_one_and_covers_them_otherwise():
    labels = [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2])]
    value = _ground_truth(Task.DETECTION, labels)
    assert fingerprint(value, Task.DETECTION) == label_hash(labels)
    red = _ground_truth(
        Task.DETECTION, [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], attributes={"color": "red"})]
    )
    blue = _ground_truth(
        Task.DETECTION, [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], attributes={"color": "blue"})]
    )
    assert len({fingerprint(x, Task.DETECTION) for x in (value, red, blue)}) == 3
    red.detections[0].color = "blue"  # edited in the App
    assert fingerprint(red, Task.DETECTION) == fingerprint(blue, Task.DETECTION)


def test_a_polygon_with_holes_goes_to_fiftyone_as_extra_rings_and_comes_back_with_them():
    outer = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    hole = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]
    holed = Label("a", bbox=[0.1, 0.1, 0.8, 0.8], polygons=[outer], holes=[hole])
    value = _ground_truth(Task.SEGMENTATION, [holed, Label("a", bbox=[0.1, 0.1, 0.8, 0.8], polygons=[outer])])
    first, second = value.polylines
    assert len(first.points) == 2 and first[HOLES_ATTRIBUTE] == 1 and not second.has_field(HOLES_ATTRIBUTE)
    back, plain = labels_from_fo(value, Task.SEGMENTATION)
    assert back.polygons == [outer] and back.holes == [hole] and back.bbox == [0.1, 0.1, 0.8, 0.8]
    assert plain.holes is None and back.attributes is None
    assert label_hash([back, plain]) == label_hash(
        [holed, Label("a", bbox=[0.1, 0.1, 0.8, 0.8], polygons=[outer])]
    )


def test_a_hole_count_that_would_leave_no_ring_is_ignored():
    ring = [(0.1, 0.1), (0.5, 0.1), (0.5, 0.5)]
    poly = fo.Polyline(label="a", points=[ring], closed=True, filled=True, **{HOLES_ATTRIBUTE: 1})
    (label,) = labels_from_fo(fo.Polylines(polylines=[poly]), Task.SEGMENTATION)
    assert len(label.polygons) == 1 and label.holes is None
