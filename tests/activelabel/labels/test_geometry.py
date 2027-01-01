import pytest

from activelabel.labels.geometry import box_iou, label_box, learned_pose_box, points_box, pose_box, rings_box
from activelabel.labels.model import Label


def test_the_box_of_a_label_comes_from_its_box_polygons_or_visible_keypoints():
    assert label_box(Label("a", bbox=[0.1, 0.2, 0.3, 0.4])) == [0.1, 0.2, 0.3, 0.4]
    ring = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.3]]
    assert label_box(Label("a", polygons=[ring])) == pytest.approx([0.1, 0.1, 0.4, 0.2])
    keypoints = [[0.2, 0.2, 2], [0.8, 0.6, 2], [0.9, 0.9, 0]]
    assert label_box(Label("a", keypoints=keypoints)) == pytest.approx([0.2, 0.2, 0.6, 0.4])
    assert label_box(Label("a")) is None


def test_the_overlap_of_two_boxes():
    assert box_iou([0, 0, 1, 1], [0, 0, 1, 1]) == 1.0
    assert box_iou([0, 0, 1, 1], [2, 2, 1, 1]) == 0.0
    assert abs(box_iou([0, 0, 2, 1], [1, 0, 2, 1]) - 1 / 3) < 1e-9
    assert box_iou([0, 0, 0, 0], [0, 0, 0, 0]) == 1.0


def test_the_box_of_points_and_of_rings_encloses_all_of_them():
    assert points_box([[0.2, 0.5], [0.6, 0.1, 2], [0.4, 0.3]]) == pytest.approx([0.2, 0.1, 0.4, 0.4])
    rings = [[[0.1, 0.1], [0.2, 0.3]], [[0.5, 0.6]]]
    assert rings_box(rings) == pytest.approx([0.1, 0.1, 0.4, 0.5])


def test_the_box_of_a_pose_is_the_box_of_its_points_with_the_annotators_margin():
    assert pose_box([[0.2, 0.3, 2], [0.4, 0.6, 1], [0.9, 0.9, 0]]) == pytest.approx([0.18, 0.27, 0.24, 0.36])
    assert pose_box([[0.5, 0.5, 2]]) == pytest.approx([0.49, 0.49, 0.02, 0.02])  # one point: the least margin
    assert pose_box([[0.0, 0.0, 2], [1.0, 1.0, 2]]) == [0.0, 0.0, 1.0, 1.0]  # kept on the image
    assert pose_box([[0, 0, 0]]) is None


def test_the_learned_pose_box_holds_the_stored_box_and_the_points_and_always_has_an_area():
    moved = Label("p", bbox=[0.2, 0.2, 0.2, 0.2], keypoints=[[0.3, 0.3, 2], [0.5, 0.6, 2]])
    assert learned_pose_box(moved) == pytest.approx([0.2, 0.2, 0.3, 0.4])
    single = Label("p", keypoints=[[0.5, 0.5, 2], [0.1, 0.1, 0]])
    assert learned_pose_box(single) == pytest.approx([0.49, 0.49, 0.02, 0.02])  # #4311
    unboxed = [[0.3, 0.3, 2], [0.5, 0.6, 2], [0.9, 0.9, 0]]
    assert learned_pose_box(Label("p", keypoints=unboxed)) == pose_box(unboxed)  # no stored box: #4374
    bare = Label("p", keypoints=[[0.3, 0.3], [0.5, 0.6]])  # points without visibility are visible
    assert learned_pose_box(bare) == pose_box([[0.3, 0.3, 2], [0.5, 0.6, 2]])
    hidden = Label("p", bbox=[0.1, 0.1, 0.0, 0.0], keypoints=[[0, 0, 0]])
    assert learned_pose_box(hidden) == [0.1, 0.1, 0.0, 0.0]  # no visible point to put a margin around
    assert learned_pose_box(Label("p", keypoints=[[0, 0, 0]])) is None
