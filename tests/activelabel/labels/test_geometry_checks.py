"""The geometry checks on the server count what the annotator's strip lists (#4079)."""

import math

import pytest

from activelabel.core.errors import CodedError
from activelabel.labels.geometry_checks import (
    Limits,
    box_iou,
    check_limits,
    contains,
    geometry_count,
    limits_of,
    ring_area,
    ring_crosses,
)
from activelabel.labels.model import Label

SQUARE = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]]
BOWTIE = [[0.1, 0.1], [0.5, 0.5], [0.5, 0.1], [0.1, 0.5]]


def test_ring_measures_as_the_annotator() -> None:
    assert ring_area(SQUARE) == pytest.approx(0.16)
    assert not ring_crosses(SQUARE)
    assert ring_crosses(BOWTIE)
    assert not ring_crosses(SQUARE[:3]), "a triangle never crosses itself"
    assert box_iou([0, 0, 0, 0], [0, 0, 0, 0]) == 0.0
    assert contains([0.1, 0.1, 0.5, 0.5], [0.2, 0.2, 0.1, 0.1])


def test_a_long_ring_is_checked_edge_by_edge() -> None:
    circle = [
        [0.5 + 0.4 * math.cos(2 * math.pi * i / 4000), 0.5 + 0.4 * math.sin(2 * math.pi * i / 4000)]
        for i in range(4000)
    ]
    assert not ring_crosses(circle)
    circle[10], circle[2000] = circle[2000], circle[10]
    assert ring_crosses(circle)


def test_the_five_checks_count_one_finding_each() -> None:
    labels = [
        Label("cat", bbox=[0.0, 0.0, 0.01, 0.01]),  # very small
        Label("dog", bbox=[0.1, 0.1, 0.4, 0.4]),
        Label("dog", bbox=[0.1, 0.1, 0.4, 0.405]),  # duplicate of the one before
        Label("dog", bbox=[0.2, 0.2, 0.1, 0.1]),  # inside both dogs
        Label("bowl", polygons=[BOWTIE]),  # crosses itself
    ]
    # the bowtie also reads as very small: its lobes cancel in the shoelace area, as in the annotator
    assert geometry_count(labels, (100, 100), Limits()) == 1 + 1 + 2 + 2


def test_suggestions_are_left_out_and_tiny_pieces_need_the_image_size() -> None:
    assert (
        geometry_count([Label("cat", bbox=[0, 0, 0.001, 0.001], score=0.9, model="m1")], (10, 10), Limits())
        == 0
    )
    dot = [[0.0, 0.0], [0.001, 0.0], [0.001, 0.001]]
    pieces = Label("bowl", polygons=[SQUARE, *([dot] * 5)])
    assert geometry_count([pieces], (100, 100), Limits()) == 1
    assert geometry_count([pieces], (0, 0), Limits()) == 0
    assert geometry_count([pieces], (100, 100), Limits(island_count=6)) == 0


def test_the_limits_kept_are_read_back_and_only_those_that_differ_are_stored() -> None:
    assert limits_of(
        {"min_area": 0.01, "island_count": 3, "duplicate_iou": 7, "island_pixels": True}
    ) == Limits(min_area=0.01, island_count=3)
    assert limits_of(None) == Limits()
    assert check_limits(
        {"min_area": 0.0005, "duplicate_iou": 0.8, "island_pixels": 16, "island_count": 5}
    ) == {"duplicate_iou": 0.8}
    assert check_limits({}) == {}


@pytest.mark.parametrize(
    "sent",
    [{"min_area": 2}, {"duplicate_iou": -0.1}, {"island_count": 2.5}, {"island_pixels": 0}, {"nope": 1}, [1]],
)
def test_a_limit_out_of_range_is_refused(sent: object) -> None:
    with pytest.raises(CodedError) as caught:
        check_limits(sent)
    assert caught.value.code == "geometry_limits_invalid"
