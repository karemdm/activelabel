import math
from collections import Counter

import pytest

from activelabel.curation.similarity import summary
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task

IDS = [f"i{k}" for k in range(8)]
DATA = {
    "groups": [{"group": 0, "size": 5, "typical": "i0"}, {"group": 1, "size": 2, "typical": "i5"}],
    "points": {
        "ids": IDS,
        "xy": [
            [0.0, 0.0],
            [0.2, 0.0],
            [0.1, 0.1],
            [0.0, 0.2],
            [0.2, 0.2],
            [0.9, 0.9],
            [0.8, 0.8],
            [0.5, 0.1],
        ],
        "group": [0, 0, 0, 0, 0, 1, 1, -1],
    },
    "points_version": "v1",
}
ACTIVE = set(IDS)


def annotations(task, images, classes=("cat", "dog")):
    return AnnotationSet(task, list(classes), images, {})


def test_size_share_annotated_typical_and_sample_of_a_cluster():
    images = {
        "i0": [Label("cat")],
        "i1": [Label("cat")],
        "i2": [Label("dog")],
        "i3": [Label("cat", score=0.9)],
    }
    out = summary.cluster_summary(
        DATA, 0, ACTIVE, annotations(Task.CLASSIFICATION, images), Task.CLASSIFICATION
    )
    assert (out["group"], out["size"], out["share"]) == (0, 5, 5 / 8)
    assert out["annotated"] == 3 / 5  # a pre-annotation waiting for review does not count
    assert out["typical"] == "i0" and out["sample"] == ["i1", "i2", "i3", "i4"]
    mix = out["mix"]
    assert mix["unit"] == "images" and mix["unlabelled"] == 2 / 5  # the same base as the classes
    assert mix["classes"] == [
        {"name": "cat", "share": 2 / 5},
        {"name": "dog", "share": 1 / 5},
    ]  # the dominant first
    assert sum(c["share"] for c in mix["classes"]) + mix["unlabelled"] == pytest.approx(1)


def test_an_excluded_typical_image_gives_the_active_one_closest_to_the_centre():
    out = summary.cluster_summary(DATA, 0, ACTIVE - {"i0"}, None, Task.CLASSIFICATION)
    assert out["size"] == 4 and out["typical"] == "i2"
    assert summary.cluster_summary(DATA, -1, ACTIVE, None, Task.DETECTION)["typical"] == "i7"
    empty = summary.cluster_summary(DATA, 4, ACTIVE, None, Task.DETECTION)
    assert (empty["size"], empty["typical"], empty["annotated"], empty["mix"]["unlabelled"]) == (
        0,
        None,
        0.0,
        0.0,
    )


def test_objects_count_in_detection_and_the_classes_past_five_add_up_to_others():
    names = ["a", "a", "a", "b", "c", "d", "e", "f", "g"]
    images = {"i0": [Label(n, bbox=[0, 0, 1, 1]) for n in names]}
    mix = summary.cluster_summary(DATA, 0, ACTIVE, annotations(Task.DETECTION, images), Task.DETECTION)["mix"]
    assert mix["unit"] == "objects" and mix["classes"][0] == {"name": "a", "share": 3 / 9}  # of the objects
    assert [c["name"] for c in mix["classes"]] == ["a", "b", "c", "d", "e"]
    assert mix["others"] == {"count": 2, "share": 2 / 9}
    assert mix["unlabelled"] == 4 / 5  # of the images: i1 to i4 have no object


def test_a_regression_cluster_gives_the_range_of_each_target():
    images = {
        "i5": [Label("age", value=10.0)],
        "i6": [Label("age", value=30.0)],
    }
    out = summary.cluster_summary(
        DATA, 1, ACTIVE, annotations(Task.REGRESSION, images, ("age", "h")), Task.REGRESSION
    )
    assert "mix" not in out and out["annotated"] == 1.0
    assert out["values"] == [{"name": "age", "count": 2, "min": 10.0, "mean": 20.0, "max": 30.0}]
    images["i6"].append(Label("h", value=2.0, model="m"))  # a predicted value waits for review (#1806)
    out = summary.cluster_summary(
        DATA, 1, ACTIVE, annotations(Task.REGRESSION, images, ("age", "h")), Task.REGRESSION
    )
    assert out["annotated"] == 0.5
    assert out["values"] == [{"name": "age", "count": 1, "min": 10.0, "mean": 10.0, "max": 10.0}]


def test_the_summary_is_kept_until_the_points_the_images_or_the_annotations_change(monkeypatch):
    monkeypatch.setattr(summary, "_cache", {})
    first = summary.cached_summary("p", DATA, 0, ACTIVE, None, Task.CLASSIFICATION)
    assert summary.cached_summary("p", DATA, 0, set(IDS), None, Task.CLASSIFICATION) is first
    labelled = annotations(Task.CLASSIFICATION, {"i0": [Label("cat")]})
    assert summary.cached_summary("p", DATA, 0, ACTIVE, labelled, Task.CLASSIFICATION)["annotated"] == 1 / 5
    regrouped = {**DATA, "points_version": "v2"}
    assert summary.cached_summary("p", regrouped, 0, ACTIVE, None, Task.CLASSIFICATION) is not first
    swapped = ACTIVE - {"i1"} | {"x"}  # same count, other images
    assert summary.cached_summary("p", DATA, 0, swapped, None, Task.CLASSIFICATION)["size"] == 4
    monkeypatch.setattr(summary, "CACHE_SIZE", 1)
    summary.cached_summary("q", DATA, 1, ACTIVE, None, Task.CLASSIFICATION)
    assert len(summary._cache) <= 4
    assert all(isinstance(kept[1], int) for kept in summary._cache.values())  # a hash, never the ids


def test_a_drawn_group_gives_its_summary_and_the_clusters_its_images_come_from():
    images = {"i5": [Label("dog")], "i7": [Label("cat")]}
    ids = ["i7", "i5", "i6", "i4", "gone", "i3"]
    out = summary.group_summary(
        DATA, ids, ACTIVE - {"i3"}, annotations(Task.CLASSIFICATION, images), Task.CLASSIFICATION
    )
    assert (out["size"], out["share"], out["annotated"]) == (4, 4 / 7, 2 / 4)
    assert out["origin"] == [{"group": 1, "count": 2}, {"group": -1, "count": 1}, {"group": 0, "count": 1}]
    assert out["typical"] == "i6"  # the closest to the center of its images on the map
    assert out["mix"]["classes"] == [{"name": "cat", "share": 1 / 4}, {"name": "dog", "share": 1 / 4}]
    off_map = summary.group_summary({}, ["i1"], ACTIVE, None, Task.CLASSIFICATION)
    assert (off_map["size"], off_map["typical"], off_map["origin"]) == (1, None, [])


def test_a_summary_counts_the_images_that_wait_for_the_review_of_a_pre_annotation():
    """#3977: the selection line says how many images are annotated, not annotated and pre-annotated."""
    images = {
        "i0": [Label("cat")],
        "i1": [Label("dog", score=0.7)],
        "i2": [Label("cat"), Label("dog", score=0.6)],
    }
    found = annotations(Task.CLASSIFICATION, images)
    out = summary.group_summary(DATA, ["i0", "i1", "i2", "i3"], ACTIVE, found, Task.CLASSIFICATION)
    assert (out["size"], out["annotated"], out["preannotated"]) == (4, 1 / 4, 2)
    assert summary.group_summary({}, ["i1"], ACTIVE, None, Task.CLASSIFICATION)["preannotated"] == 0


def test_marks_tell_the_annotated_images_and_the_class_each_has_most_often():
    images = {
        "i0": [Label("cat")],
        "i1": [
            Label("dog", bbox=(0, 0, 1, 1)),
            Label("cat", bbox=(0, 0, 1, 1)),
            Label("cat", bbox=(0, 0, 1, 1)),
        ],
        "i2": [
            Label("dog", bbox=(0, 0, 1, 1)),
            Label("cat", bbox=(0, 0, 1, 1)),
        ],  # a tie: the first class wins
        "i3": [Label("cat", score=0.9)],  # a pre-annotation is not annotated
        "i4": [],  # reviewed and found empty: annotated, with no class (#2720)
        "i5": [Label("dog")],  # excluded
        "i6": [Label("dog", bbox=(0, 0, 1, 1)), Label("cat", score=0.8)],  # partly reviewed
    }
    out = summary.image_marks(annotations(Task.DETECTION, images), ACTIVE - {"i5"}, ["cat", "dog"])
    assert out == {"annotated": ["i0", "i1", "i2", "i4"], "classes": {"cat": ["i0", "i1", "i2"]}}
    assert summary.image_marks(None, ACTIVE, ["cat"]) == {"annotated": [], "classes": {}}


def test_the_marks_are_one_number_per_point_in_the_order_of_the_map():
    marks = {"annotated": ["i0", "i1", "i2"], "classes": {"cat": ["i0"], "dog": ["i2"]}}
    out = summary.point_marks(marks, ["i2", "i9", "i1", "i0"])
    assert out == {"classes": ["cat", "dog"], "codes": [3, 0, 1, 2]}
    assert summary.point_marks({"annotated": [], "classes": {}}, []) == {"classes": [], "codes": []}


def test_stats_give_the_coverage_of_each_cluster_and_of_the_images_without_one():
    images = {
        "i0": [Label("cat")],
        "i1": [Label("cat")],
        "i2": [Label("dog", score=0.9)],  # a pre-annotation is not annotated
        "i5": [Label("dog")],
        "i7": [Label("cat")],
    }
    found = summary.cluster_stats(
        DATA, ACTIVE - {"i6"}, annotations(Task.CLASSIFICATION, images), Task.CLASSIFICATION
    )
    cat, dog = {"name": "cat", "share": 1.0}, {"name": "dog", "share": 1.0}
    assert found == [
        {"group": 0, "size": 5, "labelled": 2, "annotated": 2 / 5, "bits": 0.0, "top": cat},
        {"group": 1, "size": 1, "labelled": 1, "annotated": 1.0, "bits": 0.0, "top": dog},  # i6 is excluded
        {"group": -1, "size": 1, "labelled": 1, "annotated": 1.0, "bits": 0.0, "top": cat},
    ]


def test_stats_without_annotations_are_all_zero_and_a_cluster_without_images_stays():
    found = summary.cluster_stats(DATA, {"i0", "i7"}, None, Task.CLASSIFICATION)
    assert [(c["group"], c["size"], c["annotated"], c["bits"]) for c in found] == [
        (0, 1, 0.0, None),  # nothing to mix without a label
        (1, 0, 0.0, None),
        (-1, 1, 0.0, None),
    ]
    assert summary.cluster_stats({}, ACTIVE, None, Task.CLASSIFICATION) == []


def test_bits_tell_a_half_and_half_cluster_from_a_pure_one_and_count_objects_in_detection():
    images = {
        "i0": [Label("cat")],
        "i1": [Label("dog")],  # cluster 0: one cat, one dog
        "i5": [Label("cat")],
        "i6": [Label("cat")],  # cluster 1: only cats
    }
    found = {
        c["group"]: c["bits"]
        for c in summary.cluster_stats(
            DATA, ACTIVE, annotations(Task.CLASSIFICATION, images), Task.CLASSIFICATION
        )
    }
    assert found[0] == pytest.approx(1.0) and found[1] == 0.0
    boxes = {"i0": [Label("a", bbox=(0, 0, 1, 1))] * 3 + [Label("b", bbox=(0, 0, 1, 1))]}
    one = summary.cluster_stats(DATA, ACTIVE, annotations(Task.DETECTION, boxes), Task.DETECTION)[0]
    assert one["bits"] == pytest.approx(-(0.75 * math.log2(0.75) + 0.25 * math.log2(0.25)))  # 3 and 1 objects
    four = Counter({"a": 1, "b": 1, "c": 1, "d": 1})
    assert summary.mix_bits(four) == pytest.approx(2.0) and summary.mix_bits(Counter()) is None


def test_the_dominant_class_has_its_share_of_the_classes_counted_and_a_tie_goes_by_name():
    """#1740: the list of clusters shows the dominant class and its share."""
    assert summary.top_class(Counter({"dog": 1, "cat": 3})) == {"name": "cat", "share": 0.75}
    assert summary.top_class(Counter({"dog": 2, "cat": 2})) == {"name": "cat", "share": 0.5}
    assert summary.top_class(Counter()) is None


def test_a_regression_project_has_no_bits_and_the_summary_of_a_cluster_carries_them():
    values = {"i0": [Label("w", value=1.0)]}
    stats = summary.cluster_stats(DATA, ACTIVE, annotations(Task.REGRESSION, values, ("w",)), Task.REGRESSION)
    assert all(c["bits"] is None and c["top"] is None for c in stats)
    images = {"i0": [Label("cat")], "i1": [Label("dog")]}
    mix = summary.cluster_summary(
        DATA, 0, ACTIVE, annotations(Task.CLASSIFICATION, images), Task.CLASSIFICATION
    )["mix"]
    assert mix["bits"] == pytest.approx(1.0)
    assert summary.cluster_summary(DATA, 0, ACTIVE, None, Task.CLASSIFICATION)["mix"]["bits"] is None


def test_an_image_found_empty_is_annotated_and_a_partly_reviewed_one_is_not():
    box = (0, 0, 1, 1)
    images = {
        "i0": [],  # reviewed, no objects (#2720)
        "i1": [],
        "i2": [Label("cat", bbox=box)],
        "i3": [Label("cat", bbox=box), Label("dog", bbox=box, score=0.7)],  # a suggestion still waits (#1806)
    }
    labels = annotations(Task.DETECTION, images)
    stats = summary.cluster_stats(DATA, ACTIVE, labels, Task.DETECTION)[0]
    assert (stats["size"], stats["labelled"], stats["annotated"]) == (5, 3, 3 / 5)
    assert stats["top"] == {"name": "cat", "share": 1.0}
    out = summary.cluster_summary(DATA, 0, ACTIVE, labels, Task.DETECTION)
    assert out["annotated"] == 3 / 5
    mix = out["mix"]
    assert mix["classes"] == [{"name": "cat", "share": 1.0}]
    assert (mix["empty"], mix["unlabelled"]) == (2 / 5, 2 / 5)  # i0, i1 found empty; i3, i4 not annotated
