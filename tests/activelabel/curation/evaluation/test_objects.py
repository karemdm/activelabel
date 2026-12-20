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
