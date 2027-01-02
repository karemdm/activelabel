import numpy as np
import pytest
from PIL import Image

from activelabel.annotations import follow
from activelabel.labels.model import Label

SIZE = (160, 120)  # width, height of the frames
SIDE = 24  # side of the object, in pixels


def scene(x: int, y: int = 40, seed: int = 7, show: bool = True) -> np.ndarray:
    """A frame: a smooth background and a textured square object at (x, y)."""
    w, h = SIZE
    data = np.tile(np.linspace(60, 120, w, dtype=np.float32), (h, 1))
    if show:
        rng = np.random.default_rng(seed)
        data[y : y + SIDE, x : x + SIDE] = rng.integers(0, 255, size=(SIDE, SIDE))
    return data.astype(np.uint8)


def write_frames(tmp_path, xs, shown=None):
    paths = []
    for n, x in enumerate(xs):
        path = tmp_path / f"f{n}.png"
        Image.fromarray(scene(x, show=True if shown is None else shown[n])).save(path)
        paths.append(path)
    return paths


def rel(x: int, y: int = 40) -> list[float]:
    w, h = SIZE
    return [x / w, y / h, SIDE / w, SIDE / h]


def box(track=1, interpolated=None, model=None, score=None):
    return Label(
        "cat", bbox=[0.1, 0.1, 0.2, 0.2], track=track, interpolated=interpolated, model=model, score=score
    )


def test_4497_the_frames_of_a_follow_stop_before_the_next_keyframe_and_at_the_count():
    order = ["a", "b", "c", "d", "e", "f"]
    images = {"b": [box()], "e": [box()], "c": [box(interpolated=True)]}
    assert follow.follow_frames(order, images, 1, 1, follow.FORWARD, 20) == ["b", "c", "d"]
    assert follow.follow_frames(order, images, 1, 1, follow.BACKWARD, 20) == ["b", "a"]
    assert follow.follow_frames(order, images, 1, 4, follow.FORWARD, 20) == ["e", "f"]
    assert follow.follow_frames(order, images, 1, 4, follow.BACKWARD, 1) == ["e", "d"]
    assert follow.follow_frames(order, images, 2, 1, follow.FORWARD, 3) == ["b", "c", "d", "e"], (
        "the keyframes of another track do not stop it"
    )


def test_4497_a_suggestion_of_the_track_is_no_keyframe_that_stops_a_follow():
    order = ["a", "b", "c"]
    images = {"a": [box()], "b": [box(model="m1", score=0.9)]}
    assert follow.follow_frames(order, images, 1, 0, follow.FORWARD, 20) == ["a", "b", "c"]


def test_4497_a_step_finds_the_box_where_the_object_moved():
    moved, score = follow.step(scene(30), scene(41, y=44), (30, 40, SIDE, SIDE))
    assert moved == (41, 44, SIDE, SIDE) and score > 0.99


def test_4497_a_step_of_a_patch_without_contrast_or_too_small_finds_nothing():
    flat = np.full((SIZE[1], SIZE[0]), 90, dtype=np.uint8)
    assert follow.step(flat, flat, (30, 40, SIDE, SIDE)) == ((30, 40, SIDE, SIDE), 0.0)
    assert follow.step(scene(30), scene(30), (30, 40, 3, 3))[1] == 0.0
    assert follow.step(scene(30), scene(30)[:60], (30, 40, SIDE, SIDE))[1] == 0.0, "frames of another size"


def test_4497_pixels_and_relative_boxes_round_trip_and_stay_inside_the_frame():
    shape = (SIZE[1], SIZE[0])
    assert follow.to_relative(follow.to_pixels(rel(30), shape), shape) == pytest.approx(rel(30))
    assert follow.to_pixels([0.95, -0.1, 0.5, 0.2], shape) == (152, 0, 8, 12)


def test_4497_a_box_is_followed_through_the_frames_until_it_is_lost(tmp_path):
    paths = write_frames(tmp_path, [20, 26, 33, 40, 40], shown=[True, True, True, True, False])
    found, lost = follow.follow_boxes(paths, rel(20))
    assert lost
    assert found == [pytest.approx(rel(x)) for x in (26, 33, 40)]


def test_4497_a_box_followed_to_the_last_frame_is_not_lost(tmp_path):
    paths = write_frames(tmp_path, [60, 52, 45])
    found, lost = follow.follow_boxes(paths, rel(60))
    assert not lost and found == [pytest.approx(rel(52)), pytest.approx(rel(45))]


def test_4497_large_frames_are_read_at_a_side_of_at_most_720(tmp_path):
    path = tmp_path / "big.png"
    Image.new("L", (1440, 360), 10).save(path)
    assert follow.read_gray(path).shape == (180, 720)
