from activelabel.labels import in_progress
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


def test_the_ids_in_progress_are_the_listed_images_with_a_drawn_shape(tmp_path):
    """#3671: the counters, filters and split read the images in progress from one place."""
    assert in_progress.in_progress_ids(tmp_path, {"a": DRAWN}, ["a"]) == set()  # no file: none
    in_progress.write_in_progress(tmp_path, set(), "a", True)
    in_progress.write_in_progress(tmp_path, {"a"}, "b", True)
    in_progress.write_in_progress(tmp_path, {"a", "b"}, "c", True)
    images = {"a": DRAWN, "b": GUESS, "c": DRAWN}
    assert in_progress.in_progress_ids(tmp_path, images, ["a", "b", "c", "d"]) == {"a", "c"}
    assert in_progress.in_progress_ids(tmp_path, images, ["c"]) == {"c"}  # only among the ids asked
