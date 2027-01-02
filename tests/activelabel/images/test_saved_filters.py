import pytest

from activelabel.core.errors import CodedError, ConflictError, NotFoundError
from activelabel.images.saved_filters import (
    NAME_MAX,
    VIEWS_FILE,
    add_view,
    list_views,
    remove_view,
    rename_tag_in_views,
    rename_view,
    view_name,
)

NIGHT = {"tags": ["night"], "classes": ["cat"]}


def test_a_name_is_cleaned_and_an_empty_or_long_one_is_refused():
    assert view_name("  Night ,\t to  review ") == "Night , to review"
    for text, code in [("   ", "view_name_empty"), ("x" * (NAME_MAX + 1), "view_name_too_long")]:
        with pytest.raises(CodedError) as caught:
            view_name(text)
        assert caught.value.code == code


def test_filters_are_saved_in_order_with_ids_never_given_twice(tmp_path):
    assert list_views(tmp_path) == []
    first = add_view(tmp_path, "Night", NIGHT)
    second = add_view(tmp_path, "Day", {})
    assert (first["id"], second["id"]) == ("v001", "v002")
    assert [v["name"] for v in list_views(tmp_path)] == ["Night", "Day"]
    remove_view(tmp_path, "v002")
    assert add_view(tmp_path, "Dusk", {})["id"] == "v003"
    assert list_views(tmp_path)[0]["filter"] == NIGHT


def test_a_name_is_unique_in_any_case_but_free_for_its_own_rename(tmp_path):
    add_view(tmp_path, "Night", NIGHT)
    with pytest.raises(ConflictError) as caught:
        add_view(tmp_path, "NIGHT", {})
    assert caught.value.code == "view_name_taken"
    assert rename_view(tmp_path, "v001", "night")["name"] == "night"
    add_view(tmp_path, "Day", {})
    with pytest.raises(ConflictError):
        rename_view(tmp_path, "v002", "Night")


def test_a_saved_filter_gets_new_filters_and_keeps_its_name(tmp_path):
    """The values that no longer exist leave a saved filter (#4586)."""
    add_view(tmp_path, "Night", NIGHT)
    kept = rename_view(tmp_path, "v001", None, {"tags": ["night"], "classes": []})
    assert (kept["name"], kept["filter"]) == ("Night", {"tags": ["night"], "classes": []})
    assert list_views(tmp_path)[0] == kept


def test_an_unknown_id_is_refused(tmp_path):
    for call in (lambda: rename_view(tmp_path, "v009", "x"), lambda: remove_view(tmp_path, "v009")):
        with pytest.raises(NotFoundError) as caught:
            call()
        assert caught.value.code == "view_not_found"


def test_a_file_with_another_shape_reads_as_none(tmp_path):
    (tmp_path / VIEWS_FILE).write_text('{"views": [{"id": "v1"}, 3], "next": "x"}', encoding="utf-8")
    assert list_views(tmp_path) == []
    assert add_view(tmp_path, "A", {})["id"] == "v001"


def test_a_renamed_tag_follows_in_the_saved_filters_and_joins_the_new_name(tmp_path):
    """#4532: the filter of the old name keeps its images; the file is not written when no filter uses it."""
    add_view(tmp_path, "Night", {"tags": ["night", "dark"]})
    add_view(tmp_path, "Cats", {"classes": ["cat"]})
    assert rename_tag_in_views(tmp_path, "night", "dark") == 1
    assert [v["filter"].get("tags") for v in list_views(tmp_path)] == [["dark"], None]
    before = (tmp_path / VIEWS_FILE).stat().st_mtime_ns
    assert rename_tag_in_views(tmp_path, "gone", "other") == 0
    assert rename_tag_in_views(tmp_path, "dark", "dark") == 0
    assert (tmp_path / VIEWS_FILE).stat().st_mtime_ns == before
