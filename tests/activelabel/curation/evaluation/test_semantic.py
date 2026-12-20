import numpy

from activelabel.curation.evaluation import semantic
from activelabel.labels.model import Label

#: A 4 x 4 mask with the first three columns set (run lengths, zeros first).
THREE_COLUMNS = {"size": [4, 4], "counts": [0, 3, 1, 3, 1, 3, 1, 3, 1]}
LEFT_HALF = [0.0, 0.0, 0.5, 1.0]


def test_the_grid_is_the_photo_reduced_to_the_side_of_the_masks():
    assert semantic.grid(100, 50) == (100, 50)
    assert semantic.grid(1000, 500) == (500, 250)  # step 2
    assert semantic.grid(1025, 10) == (342, 4)  # step 3, rounded up


def test_the_truth_is_drawn_by_the_rule_of_the_training_a_later_object_on_top():
    objects = [
        Label("a", bbox=LEFT_HALF),
        Label("b", polygons=[[[0.0, 0.0], [1.0, 0.0], [1.0, 0.5], [0.0, 0.5]]]),
        Label("unknown", bbox=[0.0, 0.0, 1.0, 1.0]),  # not a class of the project: skipped
    ]
    got = semantic.truth_map(objects, ["a", "b"], 4, 4)
    assert got.tolist() == [[2, 2, 2, 2], [2, 2, 2, 2], [1, 1, 0, 0], [1, 1, 0, 0]]


def test_the_prediction_is_read_from_the_masks_and_sampled_to_the_grid():
    items = [{"label": "a", "mask": THREE_COLUMNS}, {"label": "zzz", "mask": THREE_COLUMNS}, {"label": "a"}]
    assert semantic.predicted_map(items, ["a"], 4, 4).tolist() == [[1, 1, 1, 0]] * 4
    assert semantic.predicted_map(items, ["a"], 2, 2).tolist() == [[1, 1], [1, 1]]


def test_the_matrix_of_an_image_counts_real_against_predicted():
    truth = numpy.array([[0, 1], [1, 2]])
    predicted = numpy.array([[0, 1], [2, 2]])
    assert semantic.image_matrix(truth, predicted, 3).tolist() == [[1, 0, 0], [0, 1, 1], [0, 0, 1]]


def scored():
    """Two 4 x 4 images: one with class ``a`` on its left half predicted on three columns; one empty."""
    pixels = semantic.PixelScores(
        ["a", "b"], {"i0": [Label("a", bbox=LEFT_HALF)]}, {"i0": (4, 4), "i1": (4, 4), "i2": (0, 0)}
    )
    pixels.add("i0", [{"label": "a", "score": 0.9, "mask": THREE_COLUMNS}])
    pixels.add("i1", [])
    pixels.add("i2", [])  # no size: left out
    return pixels


def test_the_scores_are_those_of_the_training_counted_by_hand():
    pixels = scored()
    assert pixels.matrix.tolist() == [[20, 4, 0], [0, 8, 0], [0, 0, 0]]
    assert pixels.scores == {"i0": 0.666667, "i1": 1.0}  # IoU of a: 8 / (8 + 12 - 8); nothing to miss on i1
    got = semantic.report(pixels, 20, 50)
    # mIoU over the classes present (b is not, the background is never in the mean); Dice 2*8 / (8 + 12)
    assert got["metrics"] == {"miou": 0.666667, "dice": 0.8, "pixel_accuracy": 0.875, "pixels": 32}
    assert got["classes"] == [
        {"class": "background", "iou": 0.833333, "dice": 0.909091, "support": 24, "predicted": 20},
        {"class": "a", "iou": 0.666667, "dice": 0.8, "support": 8, "predicted": 12},
    ]
    assert got["confusion"] == {
        "classes": ["a"],
        "other": False,
        "missing": False,
        "background": True,
        "matrix": [[8, 0], [4, 20]],  # a, then the background
    }
    assert got["worst"] == ["i0"]


def test_the_matrix_keeps_the_classes_with_the_most_pixels_and_sums_the_rest():
    matrix = [[10, 1, 0, 2], [0, 5, 0, 0], [1, 0, 7, 0], [0, 0, 1, 3]]  # background, x, y, z
    rows = semantic.class_rows(matrix, ["x", "y", "z"])
    assert [row["class"] for row in rows] == ["background", "y", "x", "z"]
    order = [0, 2, 1, 3]
    ordered = numpy.asarray(matrix)[numpy.ix_(order, order)]
    got = semantic.confusion(ordered, rows, 1)
    assert got["classes"] == ["y"] and got["other"] is True
    assert got["matrix"] == [[7, 0, 1], [1, 8, 0], [0, 3, 10]]  # y, other (x and z), background
