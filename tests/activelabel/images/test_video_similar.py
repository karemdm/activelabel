import numpy as np

from activelabel.images.video_similar import SIMILAR_LEVEL, LastFrame, nearly_equal, signature


def test_nearly_equal_counts_the_pixels_that_moved_by_much():
    before = np.zeros((90, 160), np.int16)
    noisy = before + np.int16(SIMILAR_LEVEL)  # every pixel moved, but by little
    assert nearly_equal(before, noisy)
    moved = before.copy()
    moved[:4, :8] = 200  # a small object: 32 pixels of 14400 moved by much
    assert not nearly_equal(before, moved)
    assert not nearly_equal(before, np.zeros((80, 160), np.int16))


def test_the_signature_keeps_the_proportions_on_the_longer_side():
    picture = signature(np.full((480, 640, 3), 7, np.uint8))
    assert picture.shape == (120, 160) and picture.dtype == np.int16 and int(picture[0, 0]) == 7
    assert signature(np.full((32, 16), 9, np.uint8)).shape == (160, 80)  # a grey frame stays grey


def test_the_last_frame_changes_only_when_a_frame_is_not_nearly_equal():
    last = LastFrame()
    dark, light = np.zeros((48, 64, 3), np.uint8), np.full((48, 64, 3), 200, np.uint8)
    assert not last.nearly_equal(dark)  # the first frame is always taken
    assert last.nearly_equal(dark)
    assert not last.nearly_equal(light) and last.nearly_equal(light)
    last.take(dark)
    assert last.nearly_equal(dark)
