from activelabel.annotations.duplicates import add_labels, repeated_in, same_object
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

SQUARE = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]]


def test_boxes_are_the_same_object_from_an_iou_of_095_with_the_same_class():
    box = Label("Cat", bbox=[0.1, 0.1, 0.4, 0.4])
    assert same_object(box, Label("cat", bbox=[0.1, 0.1, 0.4, 0.4]))
    assert same_object(box, Label("cat", bbox=[0.101, 0.1, 0.4, 0.4]))
    assert not same_object(box, Label("cat", bbox=[0.15, 0.1, 0.4, 0.4]))
    assert not same_object(box, Label("dog", bbox=[0.1, 0.1, 0.4, 0.4]))


def test_polygons_are_compared_by_the_area_they_cover():
    ring = Label("cat", polygons=[SQUARE])
    assert same_object(ring, Label("cat", polygons=[[SQUARE[3], *SQUARE[:3]]]))  # same shape, other start
    shifted = [[x + 0.1, y] for x, y in SQUARE]
    assert not same_object(ring, Label("cat", polygons=[shifted]))


def test_keypoints_must_be_at_the_same_places_with_the_same_visibility():
    pose = Label("p", keypoints=[[0.2, 0.2, 2], [0.4, 0.4, 2], [0, 0, 0]])
    assert same_object(pose, Label("p", keypoints=[[0.205, 0.2, 2], [0.4, 0.395, 1], [0.9, 0.9, 0]]))
    assert not same_object(pose, Label("p", keypoints=[[0.3, 0.2, 2], [0.4, 0.4, 2], [0, 0, 0]]))
    assert not same_object(pose, Label("p", keypoints=[[0.2, 0.2, 2], [0.4, 0.4, 2], [0.5, 0.5, 2]]))
    assert not same_object(pose, Label("p", keypoints=[[0.2, 0.2, 2]]))


def test_add_labels_keeps_the_new_objects_and_counts_the_present_ones():
    current = [Label("cat", bbox=[0.1, 0.1, 0.4, 0.4])]
    incoming = [
        Label("cat", bbox=[0.1, 0.1, 0.4, 0.4]),
        Label("cat", bbox=[0.6, 0.6, 0.2, 0.2]),
        Label("cat", bbox=[0.6, 0.6, 0.2, 0.2]),  # repeated inside the file
    ]
    entering, skipped = add_labels(Task.DETECTION, current, incoming)
    assert entering == [incoming[1]] and skipped == 2


def test_add_labels_classification_keeps_the_class_of_the_image():
    assert add_labels(Task.CLASSIFICATION, [Label("cat")], [Label("dog")]) == ([], 1)


def test_add_labels_regression_adds_only_the_missing_targets():
    current = [Label("age", value=3.0)]
    entering, skipped = add_labels(
        Task.REGRESSION, current, [Label("Age", value=4.0), Label("size", value=1.0)]
    )
    assert [lb.label for lb in entering] == ["size"] and skipped == 1


def test_a_polygon_with_a_hole_is_not_the_same_as_the_full_one():
    full = Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]])
    holed = Label(
        "cat",
        polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
        holes=[[[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]],
    )
    assert same_object(
        holed, Label("cat", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]], holes=holed.holes)
    )
    assert not same_object(full, holed)


def test_repeated_in_counts_the_objects_that_repeat_another_of_their_image():
    box = [0.1, 0.1, 0.4, 0.4]
    labels = {
        "i1": [Label("cat", bbox=box), Label("Cat", bbox=box), Label("cat", bbox=[0.6, 0.6, 0.2, 0.2])],
        "i2": [Label("cat", bbox=box)],
        "i3": [Label("dog", bbox=box), Label("cat", bbox=box)],  # another class: not a repeat
    }
    assert repeated_in(Task.DETECTION, labels, {"i1": "a.png"}) == (1, ["a.png \u00b7 Cat"])
    assert repeated_in(Task.CLASSIFICATION, labels) == (0, [])


def _square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``(a, a)`` to ``(b, b)``."""
    return [[a, a], [b, a], [b, b], [a, b]]


def test_an_island_in_a_hole_counts_as_part_of_the_object():
    """#4513: the island a mask holds in a hole is not cut out, as the annotator draws it."""
    square = _square
    holed = Label("cat", polygons=[square(0.1, 0.9)], holes=[square(0.2, 0.8)])
    island = Label("cat", polygons=[square(0.1, 0.9), square(0.3, 0.7)], holes=[square(0.2, 0.8)])
    assert not same_object(holed, island)
    assert same_object(island, Label("cat", polygons=island.polygons, holes=island.holes))
