"""tracks"""

import pytest
from cvat_remote_cases import (
    SETTINGS,
    FakeCvat,
    cvat,  # noqa: F401  (pytest fixtures)
    kf,
    project,
    tracked,
)

from activelabel.labels.model import Label
from activelabel.sync.cvat import tracks
from activelabel.sync.cvat.remote import CvatRemote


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


def test_a_moved_keyframe_keeps_occluded_z_order_and_the_attributes_cvat_had(cvat: FakeCvat) -> None:
    extra = {"spec_id": 901, "value": "made in CVAT"}
    key = {**kf(2, [20, 0, 30, 10]), "occluded": True, "z_order": 3, "attributes": [extra]}
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10]), key], nframes=4)
    moved = [Label("cat", bbox=[0.25, 0.5, 0.1, 0.1], track=42)]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:2": moved})
    (tr,) = cvat.tasks[tid]["ann"]["tracks"]
    (written,) = [s for s in tr["shapes"] if s["frame"] == 2]
    assert written["points"] == pytest.approx([25.0, 50.0, 35.0, 60.0])
    assert written["occluded"] is True and written["z_order"] == 3
    assert written["attributes"] == [extra]


def test_a_turned_keyframe_only_moved_keeps_its_rotation(cvat: FakeCvat) -> None:
    key = {**kf(1, [20, 20, 40, 40]), "rotation": 30}
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10]), key], nframes=3)
    shown = tracks.track_frames({"shapes": [key]}, 3)[1][0]
    seen = CvatRemote().items(SETTINGS, str(pid), project().task)[1].labels[0]
    x, y, w, h = seen.bbox
    moved = [Label("cat", bbox=[x + 0.1, y, w, h], track=42)]
    CvatRemote().write(SETTINGS, str(pid), project(), {f"{tid}:1": moved})
    (tr,) = cvat.tasks[tid]["ann"]["tracks"]
    (written,) = [s for s in tr["shapes"] if s["frame"] == 1]
    assert written["rotation"] == 30
    assert written["points"] == pytest.approx(
        [v + (10 if i % 2 == 0 else 0) for i, v in enumerate(shown["points"])]
    )
