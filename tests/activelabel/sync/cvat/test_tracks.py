"""tracks"""

import pytest

from activelabel.labels.model import Label
from activelabel.sync.cvat import tracks


def test_track_rotation_is_interpolated_the_short_way() -> None:
    a = {"type": "rectangle", "frame": 0, "points": [0, 0, 10, 10], "rotation": 350}
    b = {"type": "rectangle", "frame": 2, "points": [0, 0, 10, 10], "rotation": 10}
    shown = tracks.track_frames({"shapes": [a, b]}, 3)
    assert shown[1][0]["rotation"] == pytest.approx(0)


def test_track_rotation_starting_at_zero_is_interpolated() -> None:
    a = {"type": "rectangle", "frame": 0, "points": [0, 0, 100, 40], "rotation": 0}
    b = {"type": "rectangle", "frame": 10, "points": [0, 0, 100, 40], "rotation": 90}
    shown = tracks.track_frames({"shapes": [a, b]}, 11)
    assert shown[5][0]["rotation"] == pytest.approx(45)
    assert shown[10][0]["rotation"] == 90


def test_a_tracked_polygon_given_holes_leaves_its_track_on_that_frame_and_goes_as_a_mask() -> None:
    ring = [[2, 2], [8, 2], [8, 8], [2, 8]]
    track = {
        "id": 7,
        "label_id": 4,
        "frame": 0,
        "shapes": [{"type": "polygon", "frame": 0, "points": [v for p in ring for v in p], "outside": False}],
    }
    holed = Label(
        "cat",
        bbox=[0.2, 0.2, 0.6, 0.6],
        polygons=[[[x / 10, y / 10] for x, y in ring]],
        holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
        track=7,
    )
    frames = [{"width": 10, "height": 10}]
    plain = tracks.write_tracks([track], {0: [holed]}, {"cat": 4}, frames)
    assert plain == {0: [holed]}  # written as a plain shape (a mask), the track hidden on the frame
    assert [s.get("outside") for s in track["shapes"]] == [True]
