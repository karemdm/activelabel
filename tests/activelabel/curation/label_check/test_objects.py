import pytest

from activelabel.curation.label_check import objects as lo
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task


def box(name, x, y, w=0.2, h=0.2, score=None):
    return Label(name, bbox=[x, y, w, h], score=score)


def square(name, x, y, side=0.2, score=None):
    ring = [[x, y], [x + side, y], [x + side, y + side], [x, y + side]]
    return Label(name, polygons=[ring], score=score)


def pose(name, x, y, score=None):
    points = [[x, y, 2], [x + 0.1, y, 2], [x, y + 0.1, 2]]
    return Label(name, bbox=[x, y, 0.1, 0.1], keypoints=points, score=score)


def kinds(result):
    return sorted((o["kind"], o["index"]) for o in result["objects"])


def test_a_detection_of_the_same_class_on_the_object_agrees():
    result = lo.check_image(Task.DETECTION, [box("cat", 0.1, 0.1, score=0.9)], [box("cat", 0.1, 0.1)])
    assert result["objects"] == [] and result["mistakenness"] == pytest.approx(0.05)
    assert (result["missing"], result["spurious"], result["wrong_class"]) == (0, 0, 0)


def test_a_detection_of_another_class_on_the_object_is_a_wrong_class():
    result = lo.check_image(Task.DETECTION, [box("dog", 0.1, 0.1, score=0.9)], [box("cat", 0.1, 0.1)])
    assert result["mistakenness"] == pytest.approx(0.95)
    assert result["wrong_class"] == 1
    assert result["objects"] == [
        {"kind": "wrong_class", "index": 0, "label": "cat", "predicted": "dog", "score": 0.9}
    ]


def test_a_label_without_a_detection_is_spurious():
    result = lo.check_image(
        Task.DETECTION, [box("cat", 0.1, 0.1, score=0.9)], [box("cat", 0.1, 0.1), box("cat", 0.6, 0.6)]
    )
    assert kinds(result) == [("spurious", 1)] and result["spurious"] == 1


def test_a_label_of_an_image_the_model_found_nothing_in_is_spurious_and_has_no_mistakenness():
    result = lo.check_image(Task.DETECTION, [], [box("cat", 0.1, 0.1)])
    assert result["spurious"] == 1 and result["mistakenness"] == lo.NO_MATCH


def test_a_sure_detection_with_no_label_is_missing_but_an_unsure_one_is_not():
    sure, unsure = box("cat", 0.6, 0.6, score=0.97), box("cat", 0.1, 0.8, score=0.9)
    result = lo.check_image(Task.DETECTION, [sure, unsure], [box("cat", 0.1, 0.1)])
    assert kinds(result) == [("missing", 0), ("spurious", 0)]
    assert result["missing"] == 1


def test_a_detection_below_the_overlap_does_not_match():
    result = lo.check_image(Task.DETECTION, [box("cat", 0.5, 0.1, score=0.9)], [box("cat", 0.1, 0.1)])
    assert result["spurious"] == 1


def test_a_label_prefers_the_detection_of_its_own_class_even_when_another_is_more_confident():
    detections = [box("cat", 0.1, 0.1, score=0.6), box("dog", 0.1, 0.1, score=0.9)]
    result = lo.check_image(Task.DETECTION, detections, [box("cat", 0.1, 0.1)])
    assert result["objects"] == [] and result["mistakenness"] == pytest.approx(
        0.2
    )  # the model also sees a cat


def test_the_image_mistakenness_is_the_highest_of_its_labels():
    detections = [box("cat", 0.1, 0.1, score=0.9), box("dog", 0.6, 0.6, score=0.8)]
    result = lo.check_image(Task.DETECTION, detections, [box("cat", 0.1, 0.1), box("cat", 0.6, 0.6)])
    assert result["mistakenness"] == pytest.approx(0.9)


def test_polygons_are_matched_by_the_area_they_cover():
    right = lo.check_image(Task.SEGMENTATION, [square("a", 0.1, 0.1, score=0.9)], [square("a", 0.11, 0.1)])
    far = lo.check_image(Task.SEGMENTATION, [square("a", 0.1, 0.1, score=0.9)], [square("a", 0.25, 0.25)])
    assert right["objects"] == [] and far["spurious"] == 1


def test_a_segmentation_label_without_polygons_is_compared_by_its_box():
    result = lo.check_image(Task.SEGMENTATION, [square("a", 0.1, 0.1, score=0.9)], [box("a", 0.1, 0.1)])
    assert result["objects"] == []


def test_poses_are_matched_by_their_points():
    close = lo.check_image(Task.KEYPOINTS, [pose("p", 0.1, 0.1, score=0.9)], [pose("p", 0.1, 0.1)])
    far = lo.check_image(Task.KEYPOINTS, [pose("p", 0.7, 0.7, score=0.9)], [pose("p", 0.1, 0.1)])
    assert close["objects"] == []
    assert kinds(far) == [("spurious", 0)]


def test_a_detection_without_a_score_counts_as_sure():
    result = lo.check_image(Task.DETECTION, [box("dog", 0.1, 0.1)], [box("cat", 0.1, 0.1)])
    assert result["mistakenness"] == pytest.approx(1.0)


def test_the_overlap_measures_of_a_shape_that_is_not_drawn():
    assert lo._corners(Label("x")) == [0.0, 0.0, 0.0, 0.0]
    assert lo._corners(Label("x", keypoints=[[0.2, 0.3, 2], [0.4, 0.5, 2], [0.9, 0.9, 0]])) == [
        0.2,
        0.3,
        0.4,
        0.5,
    ]


def test_the_mask_of_an_object_leaves_its_holes_out():
    full = lo._mask(Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]]))
    holed = lo._mask(
        Label(
            "cat",
            polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
            holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
        )
    )
    assert (full > 0).sum() > (holed > 0).sum()
    assert holed[64, 64] == 0 and full[64, 64] > 0


def test_the_mask_of_an_object_keeps_an_island_in_its_hole():
    """#4513: the island a mask holds in a hole stays in the mask the check compares."""
    square = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    hole = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
    island = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]
    mask = lo._mask(Label("cat", polygons=[square, island], holes=[hole]))
    assert mask[64, 64] > 0 and mask[32, 32] == 0 and mask[16, 16] > 0
