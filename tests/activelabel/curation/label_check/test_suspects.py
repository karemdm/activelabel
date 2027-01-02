"""The list of the images the label check puts under suspicion (#1742)."""

from activelabel.curation.label_check import suspects


def test_the_open_rows_leave_out_kept_accepted_excluded_and_clean_images_and_sort_by_score():
    scores = {
        "a": {"mistakenness": 0.6, "suggested": "cat"},
        "b": {"mistakenness": 0.9, "suggested": "dog", "confidence": 0.7, "own": 0.2},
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
        "own": 0.2,
        "score": 0.9,
        "missing": 0,
        "spurious": 0,
        "reasons": ["score"],
    }
    assert rows[2]["suggested"] is None and rows[2]["confidence"] is None and rows[2]["missing"] == 2
    assert rows[1]["confidence"] is None and rows[1]["own"] is None  # a check saved before them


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
    only_pairs = {0.0: 80, **dict.fromkeys(suspects.LEVELS[1:], 0)}  # no score: only "All" lists them (#4578)
    assert suspects.first_level(only_pairs) == 0.0


def test_a_near_duplicate_pair_with_different_classes_is_listed_until_the_classes_agree():
    labels = {"a": ["cat"], "b": ["dog"], "c": ["cat"], "d": ["cat"], "e": []}
    conflicts = {"b": "a", "c": "d", "e": "a"}  # c and d agree now; e has no class
    rows = suspects.conflict_rows(conflicts, labels, kept=[])
    assert {r["id"]: (r["suggested"], r["pair"], r["pair_labels"]) for r in rows} == {
        "b": ("cat", "a", ["cat"]),
        "a": ("dog", "b", ["dog"]),
    }
    assert all(r["score"] is None and r["reasons"] == ["duplicate"] for r in rows)
    assert [r["id"] for r in suspects.conflict_rows(conflicts, labels, kept=["a"])] == ["b"]
    assert [r["id"] for r in suspects.conflict_rows(conflicts, labels, kept=["a"], only_kept=True)] == ["a"]
    assert suspects.conflict_rows({"b": "x"}, labels, kept=[]) == []  # the other image left the project


def test_the_pairs_come_first_in_every_row_and_stay_out_of_the_levels_of_a_score():
    """#4578: "≥ 95% (4)" listed four pairs without a score; a level counts only the rows that reach it."""
    found = suspects.open_rows(
        {"a": {"mistakenness": 0.9, "suggested": "dog", "confidence": 0.8}, "z": {"mistakenness": 0.7}},
        {"a": ["cat"], "b": ["dog"], "z": ["cat"]},
        kept=[],
    )
    pairs = suspects.conflict_rows({"b": "a"}, {"a": ["cat"], "b": ["dog"]}, kept=[])
    rows = suspects.merged(found, pairs)
    assert [r["id"] for r in rows] == ["b", "a", "z"]
    assert rows[1]["reasons"] == ["score", "duplicate"] and rows[1]["pair"] == "b" and rows[1]["score"] == 0.9
    page = suspects.page_of(rows, {"a": "a.jpg", "b": "b.jpg"}, None, 0, 50, 0.0)
    assert [r["id"] for r in page["items"]] == ["b", "a", "z"] and page["items"][0]["pair_name"] == "a.jpg"
    levels = dict((level, n) for level, n in page["levels"])
    assert (levels[0.0], levels[0.9], levels[0.95]) == (3, 1, 0)
    high = suspects.page_of(rows, {"a": "a.jpg", "b": "b.jpg"}, None, 0, 50, 0.9)
    assert [r["id"] for r in high["items"]] == ["a"]  # a has a score; the pair b has none
    assert not suspects.acceptable(rows[0])  # a pair is decided one by one, never by Accept all
