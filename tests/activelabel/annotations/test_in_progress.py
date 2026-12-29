from activelabel.annotations import in_progress
from activelabel.labels.model import Label

BOX = [0.1, 0.1, 0.3, 0.3]
DRAWN = [Label("cat", bbox=BOX)]
GUESS = [Label("cat", bbox=BOX, score=0.9, model="m1")]


def test_nothing_is_in_progress_without_the_file(tmp_path):
    assert in_progress.load_in_progress(tmp_path) == set()


def test_marking_and_unmarking_writes_the_list(tmp_path):
    in_progress.write_in_progress(tmp_path, set(), "a", True)
    assert in_progress.load_in_progress(tmp_path) == {"a"}
    in_progress.write_in_progress(tmp_path, {"a"}, "a", False)
    assert in_progress.load_in_progress(tmp_path) == set()


def test_an_unchanged_mark_writes_nothing(tmp_path):
    in_progress.write_in_progress(tmp_path, set(), "a", False)
    assert not in_progress.in_progress_path(tmp_path).exists()


def test_only_an_image_with_a_drawn_shape_is_in_progress():
    assert in_progress.is_in_progress({"a"}, "a", DRAWN)
    assert not in_progress.is_in_progress({"a"}, "a", GUESS), "a suggestion waits for review instead"
    assert not in_progress.is_in_progress({"a"}, "a", None)
    assert not in_progress.is_in_progress(set(), "a", DRAWN)


def test_the_mark_after_a_save():
    assert in_progress.next_in_progress(set(), "a", DRAWN, False)
    assert not in_progress.next_in_progress({"a"}, "a", DRAWN, True)
    assert in_progress.next_in_progress({"a"}, "a", DRAWN, None)
    assert not in_progress.next_in_progress(set(), "a", DRAWN, None)
    assert not in_progress.next_in_progress({"a"}, "a", [], False)
    assert not in_progress.next_in_progress(set(), "a", GUESS, False)
