import json

import pytest

from activelabel.core.storage import DamagedFile
from activelabel.images.tags import (
    TAGS_FILE,
    add_tag,
    forget_images,
    image_tags,
    load_tags,
    remove_tag,
    rename_tag,
    set_tags,
    tags_of,
)


def test_image_tags_cleans_dedupes_and_drops_system_tags():
    assert image_tags([" check ", "", "  ", "blurry", "check", "excluded", "exclude"]) == ["check", "blurry"]
    assert image_tags(("a", "b")) == ["a", "b"]
    assert image_tags([]) == []


def test_load_tags_without_a_file_is_empty(tmp_path):
    assert load_tags(tmp_path) == {}


@pytest.mark.parametrize(
    "content",
    [[], {"images": []}, {"other": 1}, {"images": {"a": "check", "b": [], "c": 3}}],
)
def test_load_tags_of_a_file_with_another_shape_is_empty(tmp_path, content):
    (tmp_path / TAGS_FILE).write_text(json.dumps(content), encoding="utf-8")
    assert load_tags(tmp_path) == {}


def test_load_tags_keeps_only_the_usable_entries(tmp_path):
    (tmp_path / TAGS_FILE).write_text(
        json.dumps({"images": {"a": ["x", 2], "b": [], "c": "no"}}), encoding="utf-8"
    )
    assert load_tags(tmp_path) == {"a": ["x", "2"]}


def test_a_damaged_file_is_reported(tmp_path):
    (tmp_path / TAGS_FILE).write_text("{not json", encoding="utf-8")
    with pytest.raises(DamagedFile):
        load_tags(tmp_path)


def test_set_tags_stores_cleaned_tags_and_counts_the_images_changed(tmp_path):
    assert set_tags(tmp_path, {"a": ["check", "check", "excluded"], "b": ["blurry"]}) == 2
    assert load_tags(tmp_path) == {"a": ["check"], "b": ["blurry"]}
    assert json.loads((tmp_path / TAGS_FILE).read_text(encoding="utf-8"))["images"] == {
        "a": ["check"],
        "b": ["blurry"],
    }


def test_set_tags_leaves_the_other_images_alone(tmp_path):
    set_tags(tmp_path, {"a": ["x"], "b": ["y"]})
    assert set_tags(tmp_path, {"a": ["z"]}) == 1
    assert load_tags(tmp_path) == {"a": ["z"], "b": ["y"]}


def test_an_empty_list_removes_the_tags(tmp_path):
    set_tags(tmp_path, {"a": ["x"], "b": ["y"]})
    assert set_tags(tmp_path, {"a": []}) == 1
    assert load_tags(tmp_path) == {"b": ["y"]}
    assert set_tags(tmp_path, {"b": ["excluded"]}) == 1  # only system tags: nothing left to keep
    assert load_tags(tmp_path) == {}


def test_unchanged_tags_return_zero_and_write_nothing(tmp_path):
    assert set_tags(tmp_path, {"a": []}) == 0
    assert not (tmp_path / TAGS_FILE).exists()
    set_tags(tmp_path, {"a": ["x"]})
    path = tmp_path / TAGS_FILE
    path.write_text(path.read_text(encoding="utf-8") + "\n", encoding="utf-8")  # a mark to see a rewrite
    before = path.read_bytes()
    assert set_tags(tmp_path, {"a": ["x", "excluded"], "zz": []}) == 0
    assert path.read_bytes() == before


def test_forget_images_removes_only_those(tmp_path):
    set_tags(tmp_path, {"a": ["x"], "b": ["y"], "c": ["z"]})
    forget_images(tmp_path, ["a", "c", "never-had-tags"])
    assert load_tags(tmp_path) == {"b": ["y"]}
    forget_images(tmp_path, {"b"})
    assert load_tags(tmp_path) == {}


def test_forget_images_without_a_file_writes_nothing(tmp_path):
    forget_images(tmp_path, ["a"])
    assert not (tmp_path / TAGS_FILE).exists()


def test_add_tag_keeps_the_other_tags_and_counts_the_images_that_changed(tmp_path):
    set_tags(tmp_path, {"a": ["blurry"], "b": ["night"]})
    assert add_tag(tmp_path, ["a", "b", "c", "a"], " night ") == 2
    assert load_tags(tmp_path) == {"a": ["blurry", "night"], "b": ["night"], "c": ["night"]}
    with pytest.raises(ValueError):
        add_tag(tmp_path, ["a"], "excluded")


def test_add_tag_refuses_a_comma_because_the_image_list_filters_by_a_comma_separated_list(tmp_path):
    with pytest.raises(ValueError):
        add_tag(tmp_path, ["a"], "a,b")
    assert load_tags(tmp_path) == {}


def test_remove_tag_takes_one_tag_off_and_counts_the_images_that_had_it(tmp_path):
    set_tags(tmp_path, {"a": ["blurry", "night"], "b": ["night"], "c": ["blurry"]})
    assert remove_tag(tmp_path, ["a", "b", "c", "never", "a"], " night ") == 2
    assert load_tags(tmp_path) == {
        "a": ["blurry"],
        "c": ["blurry"],
    }  # b had only that tag: it is not listed any more
    assert remove_tag(tmp_path, ["a", "b"], "night") == 0
    assert remove_tag(tmp_path, ["a"], "") == 0 and remove_tag(tmp_path, ["a"], "excluded") == 0


def test_rename_tag_renames_it_on_every_image_and_joins_a_tag_that_exists(tmp_path):
    set_tags(tmp_path, {"a": ["night", "x"], "b": ["night", "dusk"], "c": ["x"]})
    assert rename_tag(tmp_path, "night", " dusk ") == 2
    assert load_tags(tmp_path) == {"a": ["dusk", "x"], "b": ["dusk"], "c": ["x"]}


def test_rename_tag_to_the_same_name_or_of_an_unknown_tag_changes_nothing(tmp_path):
    set_tags(tmp_path, {"a": ["night"]})
    assert rename_tag(tmp_path, "night", "night") == 0
    assert rename_tag(tmp_path, "nope", "day") == 0
    assert load_tags(tmp_path) == {"a": ["night"]}


@pytest.mark.parametrize("name", ["", "  ", "exclude", "a,b"])
def test_rename_tag_refuses_a_name_that_is_not_a_tag(tmp_path, name):
    set_tags(tmp_path, {"a": ["night"]})
    with pytest.raises(ValueError):
        rename_tag(tmp_path, "night", name)


def test_tags_of_lists_only_the_images_asked_that_have_tags(tmp_path):
    set_tags(tmp_path, {"a": ["night"], "b": ["x"]})
    assert tags_of(tmp_path, ["a", "c", "a"]) == {"a": ["night"]}
