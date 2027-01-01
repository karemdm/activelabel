from activelabel.images.manifest import ImageRecord, frames_of
from activelabel.images.video_thin import thin_frames


def frame(key, video, number):
    return ImageRecord(key, f"{key}.jpg", "x", 8, 8, 1, "2026", video=video, frame=number, time=number / 10)


RECORDS = {
    **{f"a{n}": frame(f"a{n}", "aaaa", n * 5) for n in range(7)},
    **{f"b{n}": frame(f"b{n}", "bbbb", n) for n in range(3)},
    "photo": ImageRecord("photo", "photo.jpg", "x", 8, 8, 1, "2026"),
}


def test_one_frame_in_n_of_each_video_is_kept_in_the_order_of_the_frames():
    chosen = ["a6", "a5", "a4", "a3", "a2", "a1", "a0", "b2", "b1", "b0"]
    thinning = thin_frames(RECORDS, chosen, 3)
    assert (thinning.videos, thinning.frames) == (2, 10)
    assert thinning.kept == ["a0", "a3", "a6", "b0"]
    assert thinning.left_out == ["a1", "a2", "a4", "a5", "b1", "b2"]


def test_images_that_are_not_frames_and_unknown_ids_are_never_left_out():
    thinning = thin_frames(RECORDS, ["photo", "gone", "a0", "a1", "a1"], 2)
    assert (thinning.videos, thinning.frames, thinning.kept, thinning.left_out) == (1, 2, ["a0"], ["a1"])
    assert thin_frames(RECORDS, ["photo"], 2).frames == 0


def test_frames_without_a_place_or_at_the_same_place_are_thinned_in_the_one_frame_order():
    records = {
        "z": frame("z", "v", 4),
        "y": ImageRecord("y", "y.jpg", "x", 8, 8, 1, "2026", video="v"),
        "c": frame("c", "v", 4),
        "m": frame("m", "v", 1),
    }
    thinning = thin_frames(records, list(records), 2)
    assert frames_of(records.values(), "v") == ["y", "m", "c", "z"]
    assert (thinning.kept, thinning.left_out) == (["y", "c"], ["m", "z"])
