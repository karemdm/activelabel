"""tracks"""

import pytest

from activelabel.sync.cvat import tracks


def test_track_rotation_is_interpolated_the_short_way() -> None:
    a = {"type": "rectangle", "frame": 0, "points": [0, 0, 10, 10], "rotation": 350}
    b = {"type": "rectangle", "frame": 2, "points": [0, 0, 10, 10], "rotation": 10}
    shown = tracks.track_frames({"shapes": [a, b]}, 3)
    assert shown[1][0]["rotation"] == pytest.approx(0)
