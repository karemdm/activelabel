from activelabel.labels.marks import (
    check,
    checked_at,
    forget_images,
    item_marks,
    labeled,
    load_checks,
    marks_path,
    not_checked,
    uncheck,
)
from activelabel.labels.model import Label

BOX = [0.1, 0.1, 0.2, 0.2]


def test_a_check_holds_while_the_labels_stay_and_goes_when_they_change(tmp_path):
    images = {"a": [Label("cat", bbox=BOX)], "b": [Label("dog", bbox=BOX)]}
    added = check(tmp_path, ["a", "a", "x"], images)
    assert list(added) == ["a"], "an image without a label is left alone, a repeated id is one"
    assert checked_at(tmp_path, images) == {"a": added["a"]}
    assert check(tmp_path, ["a"], images) == {}, "already checked: it keeps its time"
    images["a"] = [Label("dog", bbox=BOX)]
    assert checked_at(tmp_path, images) == {}, "another class: no longer checked"


def test_a_new_suggestion_does_not_take_the_check_off(tmp_path):
    images = {"a": [Label("cat", bbox=BOX)]}
    check(tmp_path, ["a"], images)
    images["a"] = [Label("cat", bbox=BOX), Label("dog", bbox=BOX, score=0.4)]
    assert "a" in checked_at(tmp_path, images)
    assert item_marks(load_checks(tmp_path), "a", images["a"])["checked_at"]


def test_labeled_images_are_those_with_a_confirmed_label_or_reviewed_empty():
    assert labeled([]) and labeled([Label("cat")])
    assert not labeled(None) and not labeled([Label("cat", score=0.9)])


def test_the_count_of_not_checked_keeps_to_the_labeled_images_given(tmp_path):
    images = {"a": [Label("cat")], "b": [], "c": [Label("cat", score=0.5)], "d": [Label("dog")]}
    check(tmp_path, ["a"], images)
    assert not_checked(tmp_path, images, ["a", "b", "c", "d", "e"]) == 2
    assert not_checked(tmp_path, images, ["a", "d"]) == 1


def test_uncheck_takes_the_check_back_and_the_file_goes_with_the_last(tmp_path):
    images = {"a": [Label("cat")], "b": [Label("dog")]}
    check(tmp_path, ["a", "b"], images)
    assert uncheck(tmp_path, ["a", "z"]) == ["a"]
    assert list(load_checks(tmp_path)) == ["b"]
    assert uncheck(tmp_path, ["b"]) == ["b"]
    assert not marks_path(tmp_path).exists()
    assert item_marks({}, "b", images["b"]) == {}


def test_forget_images_drops_every_mark_of_the_images_and_keeps_the_others(tmp_path):
    labels = {"a": [Label("cat", bbox=BOX)], "b": [Label("cat", bbox=BOX)]}
    check(tmp_path, ["a", "b"], labels)
    assert forget_images(tmp_path, ["a", "ghost"]) is True
    assert list(load_checks(tmp_path)) == ["b"]
    assert forget_images(tmp_path, ["a"]) is False
    forget_images(tmp_path, ["b"])
    assert not marks_path(tmp_path).exists()
