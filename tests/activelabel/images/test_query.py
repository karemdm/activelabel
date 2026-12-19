import pytest

from activelabel.core.errors import CodedError
from activelabel.images import query
from activelabel.images.manifest import ImageRecord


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
