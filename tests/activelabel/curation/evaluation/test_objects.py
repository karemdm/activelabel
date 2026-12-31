from types import SimpleNamespace

from activelabel.curation.evaluation import objects
from activelabel.labels.tasks import Task


class View:
    """A view whose ``values`` answers given columns and remembers the fields asked for."""

    def __init__(self, columns):
        self.columns = columns
        self.asked = []

    def values(self, names):
        self.asked.append(names)
        return self.columns


def test_the_counts_of_an_image_keep_only_the_confident_predictions():
    view = View(
        [
            ["i0", "i1", "i2"],
            [[0.9, 0.1], [0.3], None],  # confidences of the predictions
            [["tp", "fp"], ["tp"], None],  # what FiftyOne said of each prediction
            [["tp"], ["tp", "fn"], ["fn"]],  # and of each object
        ]
    )
    counts = objects.image_counts(view, Task.DETECTION, "eval_m1", "eval_m1", 0.5)
    assert counts == {"i0": [1, 0, 0], "i1": [0, 0, 2], "i2": [0, 0, 1]}
    assert view.asked[0][1] == "eval_m1.detections.confidence"


def test_polygons_are_read_from_their_polylines():
    view = View([[], [], [], []])
    objects.image_counts(view, Task.SEGMENTATION, "eval_m2", "eval_m2", 0.25)
    assert view.asked[0][1:] == [
        "eval_m2.polylines.confidence",
        "eval_m2.polylines.eval_m2",
        "ground_truth.polylines.eval_m2",
    ]


def test_the_totals_add_the_images_and_divide_only_by_something():
    got = objects.totals({"i0": [1, 0, 0], "i1": [1, 1, 2]})
    assert got == {"precision": 0.666667, "recall": 0.5, "f1": 0.571429, "tp": 2, "fp": 1, "fn": 2}
    assert objects.totals({}) == {"precision": 0.0, "recall": 0.0, "f1": 0.0, "tp": 0, "fp": 0, "fn": 0}


def test_the_worst_images_have_the_most_mistakes_and_a_perfect_one_is_left_out():
    counts = {"a": [1, 0, 0], "b": [0, 1, 0], "c": [0, 2, 1], "d": [3, 0, 1]}
    assert objects.worst(counts, 10) == ["c", "b", "d"]
    assert objects.worst(counts, 1) == ["c"]


def test_the_boxes_of_an_image_tell_right_wrong_and_missed_at_the_threshold():
    """#2545: a prediction under the threshold is left out and an object only it found is a miss."""
    view = View(
        [
            ["i0", "i1"],
            [["cat", "dog", "cat"], ["cat"]],  # labels of the predictions
            [[0.9, 0.8, 0.1], [0.7]],  # their confidences
            [["tp", "fp", "tp"], ["tp"]],  # what FiftyOne said of each
            [["g0", None, "g1"], ["g2"]],  # the object each one matched
            [[[0.1, 0.1, 0.2, 0.2], [0.5, 0.5, 0.1, 0.1], [0.7, 0.7, 0.1, 0.1]], [[0, 0, 1, 1]]],
            [["g0", "g1", "g3"], ["g2"]],  # the ids of the objects of the person
            [["cat", "cat", "dog"], ["cat"]],
            [[[0.1, 0.1, 0.2, 0.2], [0.7, 0.7, 0.1, 0.1], [0.3, 0.3, 0.3, 0.3]], [[0, 0, 1, 1]]],
        ]
    )
    boxes = objects.image_boxes(view, Task.DETECTION, "eval_m1", "eval_m1", 0.5)
    assert [(b["status"], b["label"]) for b in boxes["i0"]] == [
        ("tp", "cat"),
        ("fp", "dog"),
        ("fn", "cat"),  # g1 was found only by the prediction under the threshold
        ("fn", "dog"),
    ]
    assert boxes["i0"][0] == {"status": "tp", "label": "cat", "score": 0.9, "bbox": [0.1, 0.1, 0.2, 0.2]}
    assert boxes["i0"][2]["score"] is None
    assert [b["status"] for b in boxes["i1"]] == ["tp"]
    assert view.asked[0][4] == "eval_m1.detections.eval_m1_id"
    counts = objects.image_counts(
        View([["i0"], [[0.9, 0.8, 0.1]], [["tp", "fp", "tp"]], [["tp", "tp", "fn"]]]),
        Task.DETECTION,
        "eval_m1",
        "eval_m1",
        0.5,
    )
    assert counts["i0"][1:] == [1, 2]  # the same one fp and two misses as the boxes


def test_the_boxes_of_a_segmentation_are_polygons_and_an_image_without_objects_has_none():
    view = View(
        [
            ["i0", "i1"],
            [["cat"], None],
            [[0.9], None],
            [["fp"], None],
            [[None], None],
            [[[[[0.123456, 0.2], [0.3, 0.4], [0.5, 0.1]]]], None],
            [None, None],
            [None, None],
            [None, None],
        ]
    )
    boxes = objects.image_boxes(view, Task.SEGMENTATION, "eval_m2", "eval_m2", 0.25)
    assert boxes["i0"] == [
        {
            "status": "fp",
            "label": "cat",
            "score": 0.9,
            "polygons": [[[0.1235, 0.2], [0.3, 0.4], [0.5, 0.1]]],
        }
    ]
    assert boxes["i1"] == []
    assert view.asked[0][5] == "eval_m2.polylines.points"


def test_the_images_with_a_mistake_of_each_class_count_misses_and_extras_at_the_threshold():
    """#4107: a class's wrong images are those with one of its objects missed or a wrong guess of it."""
    rows = [
        ["i0", "i1", "i2"],
        [["car", "car"], ["bus"], ["car"]],  # predicted labels
        [[0.9, 0.2], [0.8], [0.7]],  # their confidence
        [["tp", "fp"], ["fp"], ["tp"]],  # FiftyOne's marks
        [["car"], ["car"], ["car", "car"]],  # the objects drawn
    ]
    view = SimpleNamespace(values=lambda names: rows)
    out = objects.class_errors(view, Task.DETECTION, "eval_m1", "eval_m1_pred", 0.5)
    assert out == {"bus": ["i1"], "car": ["i1", "i2"]}  # i0: the extra car is under the threshold
