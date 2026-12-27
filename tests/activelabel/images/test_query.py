import pytest

from activelabel.core.errors import CodedError
from activelabel.images import curation_record, query
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import AnnotationSet, Label
from activelabel.labels.tasks import Task


def _record(name: str, **fields) -> ImageRecord:
    return ImageRecord(
        id=name, name=name, file=f"{name}.jpg", width=1, height=1, size_bytes=1, added="", **fields
    )


def test_flagged_keeps_a_status_a_flag_and_the_order_of_the_ids():
    records = [_record("a", issues=["blurry"]), _record("b", status="excluded"), _record("c")]
    assert [r.id for r in query.flagged(records, "active", "", "")] == ["a", "c"]
    assert [r.id for r in query.flagged(records, "all", "any", "")] == ["a"]
    assert [r.id for r in query.flagged(records, "all", "", "c,a")] == ["c", "a"]


def test_any_skips_the_images_with_only_informative_checks():
    """Grayscale, small and odd aspect describe an image; they are not problems (#1735)."""
    records = [_record("gray", issues=["grayscale", "small"]), _record("dark", issues=["grayscale", "dark"])]
    assert [r.id for r in query.flagged(records, "all", "any", "")] == ["dark"]
    assert [r.id for r in query.flagged(records, "all", "grayscale", "")] == ["gray", "dark"]


def test_named_ignores_case_and_keeps_all_without_a_text():
    records = [_record("Cat"), _record("dog")]
    assert [r.id for r in query.named(records, " CAT ")] == ["Cat"]
    assert query.named(records, " ") == records


def test_among_keeps_the_order_of_the_members_or_of_the_records():
    records = [_record("a"), _record("b"), _record("c")]
    assert [r.id for r in query.among(records, ["c", "a", "x"])] == ["c", "a"]
    assert [r.id for r in query.among(records, ["c", "a"], reorder=False)] == ["a", "c"]


def test_similar_needs_a_similarity_map(tmp_path):
    with pytest.raises(CodedError) as error:
        query.similar(tmp_path, "a", 3)
    assert error.value.code == "similarity_map_needed"


def test_a_card_counts_reviewed_labels_and_suggestions_apart(tmp_path):
    """#1806: a card said "100 annotations" for an image with 100 suggestions waiting for review."""
    suggested = Label("a", bbox=[0, 0, 1, 1], score=0.9, model="m1")
    labels = {"half": [Label("a", bbox=[0, 0, 1, 1]), suggested, suggested], "pre": [suggested]}
    annotations = AnnotationSet(Task.DETECTION, ["a"], labels, {})
    page = [_record("half"), _record("pre"), _record("none")]
    items = query.page_items(tmp_path, Manifest(tmp_path), page, annotations, query.Ranks({}, {}), {})
    assert [(i["labels"], i["suggestions"], i["classes"]) for i in items] == [
        (1, 2, ["a"]),
        (0, 1, []),
        (0, 0, []),
    ]


def test_sort_by_date_added_goes_both_ways():
    """The sorts "Oldest first" and "Newest first" are the two directions of the same column."""
    old, new = _record("old"), _record("new")
    old.added, new.added = "2026-01-01", "2026-02-01"
    assert [r.id for r in query.sort_records([new, old], "added", {}, {})] == ["old", "new"]
    assert [r.id for r in query.sort_records([old, new], "added_desc", {}, {})] == ["new", "old"]


def test_a_card_kept_in_curation_lists_its_kept_problems_apart(tmp_path):
    """#2939: an image kept as it is still showed "Blurry" on its card, as if it were still a problem."""
    curation_record.save_reviewed(tmp_path, {"kept": ["blurry"]})
    page = [_record("kept", issues=["blurry", "dark"]), _record("other", issues=["blurry"])]
    items = query.page_items(tmp_path, Manifest(tmp_path), page, None, query.Ranks({}, {}), {})
    assert [(i["issues"], i.get("kept")) for i in items] == [(["dark"], ["blurry"]), (["blurry"], None)]


def test_the_kept_filter_lists_the_images_kept_with_a_problem(tmp_path):
    """#2939: the images kept as they are can be listed again, to count them as problems once more."""
    reviewed = {"kept": ["blurry"], "fixed": ["dark"]}
    records = [
        _record("kept", issues=["blurry"]),
        _record("fixed", issues=[]),
        _record("other", issues=["blurry"]),
    ]
    assert [r.id for r in query.flagged(records, "all", query.KEPT, "", reviewed)] == ["kept"]
    assert [r.id for r in query.flagged(records, "all", "any", "", reviewed)] == ["other"]
