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
        "reasons": ["score"],
    }
    assert rows[2]["suggested"] is None and rows[2]["confidence"] is None and rows[2]["missing"] == 2
    assert rows[1]["confidence"] is None  # a check saved before the confidence


def test_a_row_says_why_it_is_suspect_and_accept_all_takes_only_confident_suggestions():
    row = {"mistakenness": 0.347, "issue": True, "missing": 1}
    assert suspects.reasons(row) == ["issue", "missing"]
    assert suspects.reasons({"mistakenness": 0.9, "spurious": 2}) == ["score", "spurious"]
    rows = suspects.open_rows(
        {
            "a": {"mistakenness": 0.9, "suggested": "dog", "confidence": 0.8},
            "b": {"mistakenness": 0.8, "suggested": "dog", "confidence": 0.31},  # a weak model's guess
            "c": {"mistakenness": 0.7, "suggested": "dog"},  # an older check: no probability
        },
        {"a": ["cat"], "b": ["cat"], "c": ["cat"]},
        kept=[],
    )
    assert [suspects.acceptable(r) for r in rows] == [True, False, False]
    page = suspects.page_of(rows, {}, None, 0, 50, min_score=0.0)
    assert (page["suggestions"], page["acceptable"], page["accept_confidence"]) == (3, 1, 0.5)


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


def test_a_suggestion_the_check_hardly_believes_is_left_out_of_the_row():
    """#2305: a suggestion at 0.3% was still offered to accept."""
    scores = {
        "a": {"mistakenness": 0.9, "suggested": "dog", "confidence": 0.003},
        "b": {"mistakenness": 0.8, "suggested": "dog", "confidence": suspects.MIN_SUGGESTION},
    }
    rows = suspects.open_rows(scores, {"a": ["cat"], "b": ["cat"]}, kept=[])
    assert [(r["id"], r["suggested"], r["confidence"]) for r in rows] == [
        ("a", None, None),
        ("b", "dog", suspects.MIN_SUGGESTION),
    ]


def test_the_list_starts_from_the_lowest_score_that_keeps_one_page():
    """#2305: 1,524 suspects meant 31 pages; the list now opens on a few dozen, the highest scores."""
    many = {
        f"i{n:04d}": {"mistakenness": 0.5 + n / 2200} for n in range(1000)
    }  # 10 at 0.95 or more, 120 at 0.9
    rows = suspects.open_rows(many, {i: ["cat"] for i in many}, kept=[])
    page = suspects.page_of(rows, {}, None, 0, 50)
    levels = dict(page["levels"])
    assert page["min_score"] == 0.95 and page["total"] == levels[0.95] <= suspects.PAGE_SIZE
    assert levels[0.0] == page["all"] == 1000 and levels[0.9] > suspects.PAGE_SIZE
    chosen = suspects.page_of(rows, {}, None, 0, 50, min_score=0.0)
    assert chosen["min_score"] == 0.0 and chosen["total"] == 1000
    assert suspects.first_level({level: 999 for level in suspects.LEVELS}) == suspects.LEVELS[-1]
    assert suspects.first_level({}) == 0.0
