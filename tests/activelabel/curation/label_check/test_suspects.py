"""The list of the images the label check puts under suspicion (#1742)."""

import pytest

from activelabel.curation.label_check import suspects


@pytest.mark.parametrize(
    ("row", "expected"),
    [
        ({"mistakenness": 0.5}, True),
        ({"mistakenness": 0.49}, False),
        ({"mistakenness": 0.1, "issue": True}, True),
        ({"missing": 1}, True),
        ({"spurious": 2}, True),
        ({}, False),
        (None, False),
    ],
)
def test_a_row_is_suspect_by_its_score_its_issue_or_its_objects(row, expected):
    assert suspects.is_suspect(row) is expected


def test_the_open_rows_leave_out_kept_accepted_excluded_and_clean_images_and_sort_by_score():
    scores = {
        "a": {"mistakenness": 0.6, "suggested": "cat"},
        "b": {"mistakenness": 0.9, "suggested": "dog", "confidence": 0.7},
        "c": {"mistakenness": 0.7, "suggested": "cat"},  # accepted: its label is the suggestion now
        "d": {"mistakenness": 0.8},  # kept
        "e": {"mistakenness": 0.95},  # excluded: not among the images
        "f": {"mistakenness": 0.2},  # not suspicious
        "g": {"mistakenness": 0.0, "missing": 2},
    }
    labels = {"a": ["dog"], "b": ["cat"], "c": ["cat"], "d": ["cat"], "f": ["cat"], "g": []}
    rows = suspects.open_rows(scores, labels, kept=["d"])
    assert [r["id"] for r in rows] == ["b", "a", "g"]
    assert rows[0] == {
        "id": "b",
        "labels": ["cat"],
        "suggested": "dog",
        "confidence": 0.7,
        "score": 0.9,
        "missing": 0,
        "spurious": 0,
    }
    assert rows[2]["suggested"] is None and rows[2]["confidence"] is None and rows[2]["missing"] == 2
    assert rows[1]["confidence"] is None  # a check saved before the confidence


def test_a_page_has_the_names_the_class_counts_and_the_class_filter():
    rows = suspects.open_rows(
        {i: {"mistakenness": s} for i, s in (("a", 0.9), ("b", 0.8), ("c", 0.7))},
        {"a": ["cat"], "b": ["dog"], "c": ["cat", "cat"]},
        kept=[],
    )
    page = suspects.page_of(rows, {"a": "a.jpg"}, "cat", offset=1, limit=1)
    assert page["items"] == [{**rows[2], "name": "c"}]  # an unknown name shows the id
    assert (page["total"], page["all"], page["classes"]) == (2, 3, {"cat": 2, "dog": 1})
    assert len(suspects.page_of(rows, {}, None, 0, 10_000)["items"]) == 3
