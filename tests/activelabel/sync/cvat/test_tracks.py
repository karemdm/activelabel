"""tracks"""

from pathlib import Path

import pytest
from cvat_remote_cases import (
    SETTINGS,
    FakeCvat,
    cvat,  # noqa: F401  (pytest fixtures)
    kf,
    project,
    tracked,
)

from activelabel.annotations import VideoTarget, parse
from activelabel.images.manifest import ImageRecord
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


def _box(x: float, track: int = 7, interpolated: bool | None = None, name: str = "cat") -> Label:
    return Label(name, bbox=[x, 0.1, 0.2, 0.2], track=track, interpolated=interpolated)


FRAMES = [{"width": 100, "height": 100}] * 6


def test_4362_a_track_made_here_becomes_a_cvat_track_of_its_keyframes() -> None:
    per = {
        1: [_box(0.1)],
        2: [_box(0.2, interpolated=True)],
        3: [_box(0.3, interpolated=True)],
        4: [_box(0.4)],
    }
    made: list[dict] = []
    plain = tracks.write_tracks(made, per, {"cat": 4}, FRAMES)
    assert plain == {1: [], 2: [], 3: [], 4: []}  # nothing left as a loose shape
    (track,) = made
    assert "id" not in track and track["label_id"] == 4 and track["frame"] == 1 and track["group"] == 0
    assert [(s["frame"], s["outside"]) for s in track["shapes"]] == [(1, False), (4, False), (5, True)]
    assert track["shapes"][1]["points"] == pytest.approx([40, 10, 60, 30])
    assert all("label_id" not in s and "source" not in s for s in track["shapes"])
    shown = tracks.track_frames(track, 6)
    assert sorted(shown) == [1, 2, 3, 4]  # CVAT fills 2 and 3 as interpolation did
    assert shown[2][0]["points"] == pytest.approx([20, 10, 40, 30]) and shown[2][1] is False


def test_4362_a_track_made_here_of_only_interpolated_boxes_stays_plain_shapes() -> None:
    per = {2: [_box(0.2, interpolated=True)]}
    made: list[dict] = []
    assert tracks.write_tracks(made, per, {"cat": 4}, FRAMES) == per
    assert made == []


def test_4362_one_cvat_track_per_class_and_a_gap_gets_a_keyframe_and_outside() -> None:
    per = {
        0: [_box(0.0), _box(0.5, track=8, name="dog")],
        1: [_box(0.1, interpolated=True)],  # frame 2 has no box of track 7: CVAT would not hold frame 1
        3: [_box(0.3), _box(0.5, track=8, name="dog")],
    }
    made: list[dict] = []
    tracks.write_tracks(made, per, {"cat": 4, "dog": 5}, FRAMES)
    cat, dog = sorted(made, key=lambda t: t["label_id"])
    assert [(s["frame"], s["outside"]) for s in cat["shapes"]] == [
        (0, False),
        (1, False),
        (2, True),
        (3, False),
        (4, True),
    ]
    assert [(s["frame"], s["outside"]) for s in dog["shapes"]] == [
        (0, False),
        (1, True),
        (3, False),
        (4, True),
    ]


def test_4362_an_interpolated_box_cvat_shows_as_it_is_is_no_keyframe_of_a_cvat_track() -> None:
    track = {"id": 42, "label_id": 4, "frame": 0, "shapes": [kf(0, [0, 0, 20, 20]), kf(4, [40, 0, 60, 20])]}
    filled = Label(
        "cat", bbox=[0.2, 0.0, 0.2, 0.2], track=42, interpolated=True
    )  # what CVAT shows on frame 2
    plain = tracks.write_tracks([track], {2: [filled]}, {"cat": 4}, FRAMES)
    assert plain == {2: []}
    assert [s["frame"] for s in track["shapes"]] == [0, 4]  # no keyframe, and not hidden on frame 2


def test_4497_a_box_followed_off_the_line_becomes_a_keyframe_of_the_cvat_track() -> None:
    track = {"id": 42, "label_id": 4, "frame": 0, "shapes": [kf(0, [0, 0, 20, 20]), kf(4, [40, 0, 60, 20])]}
    per = {
        1: [Label("cat", bbox=[0.1, 0.0, 0.2, 0.2], track=42, interpolated=True)],  # on the line
        2: [Label("cat", bbox=[0.25, 0.1, 0.2, 0.2], track=42, interpolated=True)],  # followed: off it
    }
    assert tracks.write_tracks([track], per, {"cat": 4}, FRAMES) == {1: [], 2: []}
    shown = tracks.track_frames(track, 6)
    assert shown[2][0]["points"] == pytest.approx([25, 10, 45, 30]) and shown[2][1], "a keyframe"
    # with a keyframe on frame 2, CVAT would fill frame 1 elsewhere: it is kept as a keyframe too
    assert shown[1][0]["points"] == pytest.approx([10, 0, 30, 20])
    assert [s["frame"] for s in track["shapes"]] == [0, 1, 2, 4]
    assert shown[3][0]["points"] == pytest.approx([32.5, 5, 52.5, 25]) and not shown[3][1]


def test_4497_boxes_followed_past_the_last_keyframe_of_a_cvat_track_are_keyframes() -> None:
    track = {"id": 42, "label_id": 4, "frame": 0, "shapes": [kf(0, [0, 0, 20, 20]), kf(1, [10, 0, 30, 20])]}
    track["shapes"].append({**kf(2, [10, 0, 30, 20]), "outside": True})
    per = {
        f: [Label("cat", bbox=[0.1 + 0.1 * f, 0.0, 0.2, 0.2], track=42, interpolated=True)] for f in (2, 3)
    }
    tracks.write_tracks([track], per, {"cat": 4}, FRAMES)
    shown = tracks.track_frames(track, 6)
    assert sorted(shown) == [0, 1, 2, 3]
    assert [shown[f][0]["points"][0] for f in (2, 3)] == pytest.approx([30, 40])


def test_4497_a_track_made_here_keeps_the_boxes_followed_between_its_keyframes() -> None:
    per = {
        1: [_box(0.1)],
        2: [Label("cat", bbox=[0.25, 0.2, 0.2, 0.2], track=7, interpolated=True)],  # followed
        3: [_box(0.3, interpolated=True)],
        4: [_box(0.4)],
    }
    made: list[dict] = []
    tracks.write_tracks(made, per, {"cat": 4}, FRAMES)
    (track,) = made
    shown = tracks.track_frames(track, 6)
    assert shown[2][0]["points"] == pytest.approx([25, 20, 45, 40])
    assert shown[3][0]["points"] == pytest.approx([30, 10, 50, 30])
    assert [(s["frame"], s["outside"]) for s in track["shapes"]] == [
        (1, False),
        (2, False),
        (3, False),
        (4, False),
        (5, True),
    ]


def test_4497_a_followed_track_goes_to_cvat_and_comes_back_as_it_was(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10]), kf(1, [5, 0, 15, 10])], nframes=4)
    followed = {f: [0.1 * f + 0.05 * (f - 1) ** 2, 0.05 * f, 0.2, 0.2] for f in (2, 3)}
    updates = {f"{tid}:{f}": [Label("cat", bbox=b, track=42, interpolated=True)] for f, b in followed.items()}
    CvatRemote().write(SETTINGS, str(pid), project(), updates)
    seen = CvatRemote().items(SETTINGS, str(pid), project().task)
    for f, b in followed.items():
        assert seen[f].labels[0].bbox == pytest.approx(b) and seen[f].labels[0].track == 42


def test_4362_a_write_creates_the_track_made_here_next_to_the_cvat_track(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10]), kf(3, [30, 0, 40, 10])], nframes=4)
    updates = {
        f"{tid}:1": [_box(0.5, track=43)],
        f"{tid}:2": [_box(0.6, track=43, interpolated=True)],
        f"{tid}:3": [_box(0.7, track=43)],
    }
    CvatRemote().write(SETTINGS, str(pid), project(), updates)
    ann = cvat.tasks[tid]["ann"]
    assert ann["shapes"] == []
    old, new = sorted(ann["tracks"], key=lambda t: t["frame"])
    assert old["id"] == 42 and all(s["outside"] for s in old["shapes"] if s["frame"] >= 1)  # hidden there
    assert new["id"] != 42 and [s["frame"] for s in new["shapes"]] == [1, 3]
    seen = CvatRemote().items(SETTINGS, str(pid), project().task)
    assert seen[2].labels[0].bbox == pytest.approx([0.6, 0.1, 0.2, 0.2])
    # frame 2 is filled by CVAT between keyframes 1 and 3: it stays interpolated, it does not teach (#4448)
    assert seen[2].labels[0].track == new["id"] and seen[2].labels[0].interpolated
    assert not seen[1].labels[0].interpolated and not seen[3].labels[0].interpolated


def test_4424_a_track_ends_with_the_job_of_its_last_keyframe() -> None:
    a = {"type": "rectangle", "frame": 1, "points": [0, 0, 10, 10]}
    b = {"type": "rectangle", "frame": 2, "points": [4, 0, 14, 10]}
    track = {"shapes": [a, b]}
    jobs = [(0, 2), (3, 5)]
    assert tracks.job_end(track, jobs, 6) == 3
    assert sorted(tracks.track_frames(track, tracks.job_end(track, jobs, 6))) == [1, 2]
    assert tracks.job_end(track, [], 6) == 6, "jobs unknown: the whole task"
    assert tracks.job_end(track, [(0, 3), (2, 5)], 6) == 6, "overlapping jobs: the last one holding it"
    assert tracks.job_end({"shapes": []}, jobs, 6) == 6


def test_4482_filled_frames_are_the_box_frames_that_are_not_keyframes() -> None:
    track = {"shapes": [kf(2, [0, 0, 10, 10]), kf(5, [30, 0, 40, 10]), kf(9, [30, 0, 40, 10], outside=True)]}
    assert tracks.filled_frames(tracks.track_frames(track, 12)) == {3, 4, 6, 7, 8}, "held until the outside"
    hidden = {"shapes": [kf(0, [0, 0, 10, 10], outside=True), kf(3, [0, 0, 10, 10]), kf(5, [0, 0, 10, 10])]}
    assert tracks.filled_frames(tracks.track_frames(hidden, 7)) == {4, 6}, "held after the last keyframe"
    poly = {"shapes": [kf(0, [0, 0, 5, 0, 5, 5], "polygon"), kf(3, [0, 0, 6, 0, 6, 6], "polygon")]}
    assert tracks.filled_frames(tracks.track_frames(poly, 5)) == set(), "a polygon keeps its keyframe"
    assert tracks.filled_frames({}) == set()


CVAT_VIDEO = """<annotations><version>1.1</version>
<meta><task><mode>interpolation</mode><start_frame>0</start_frame><stop_frame>11</stop_frame>
<original_size><width>100</width><height>100</height></original_size>
<labels><label><name>cat</name></label></labels></task></meta>
<track id="42" label="cat">{boxes}</track></annotations>"""


def _cvat_video_box(frame: int, x: float, keyframe: int, outside: int = 0) -> str:
    """One ``<box>`` of a track as CVAT's export of a video writes it."""
    return (
        f'<box frame="{frame}" outside="{outside}" occluded="0" keyframe="{keyframe}" '
        f'xtl="{x}" ytl="0" xbr="{x + 10}" ybr="10"/>'
    )


def _video_target() -> VideoTarget:
    """A video task of 12 frames of 100x100 that takes every frame."""
    frames = {
        f: ImageRecord(f"id{f}", f"clip/{f}.jpg", f"images/{f}.jpg", 100, 100, 1, "t", video="v", frame=f)
        for f in range(12)
    }
    return VideoTarget(1, "v", "clip.mp4", 100, 100, 0, 11, 1, frames)


def test_4482_a_pull_and_the_import_of_the_cvat_video_export_mark_the_same_frames_interpolated(
    cvat: FakeCvat, tmp_path: Path
) -> None:
    shapes = [kf(2, [0, 0, 10, 10]), kf(5, [30, 0, 40, 10]), kf(9, [30, 0, 40, 10], outside=True)]
    pid, _ = tracked(cvat, shapes, nframes=12)
    items = CvatRemote().items(SETTINGS, str(pid), project().task)
    pulled = {f: item.labels[0].interpolated for f, item in enumerate(items) if item.labels}
    boxes = [_cvat_video_box(f, 10 * (f - 2), 1 if f == 2 else 0) for f in range(2, 5)]
    boxes += [_cvat_video_box(f, 30, 1 if f == 5 else 0) for f in range(5, 9)]
    boxes.append(_cvat_video_box(9, 30, 1, outside=1))
    xml = tmp_path / "annotations.xml"
    xml.write_text(CVAT_VIDEO.format(boxes="".join(boxes)), encoding="utf-8")
    target = _video_target()
    result = parse([xml], "cvatvideo", target.images(), target)
    imported = {
        f: result.labels[rec.id][0].interpolated
        for f, rec in target.frames.items()
        if result.labels.get(rec.id)
    }
    assert pulled == imported == {2: None, 3: True, 4: True, 5: None, 6: True, 7: True, 8: True}


def test_4607_the_box_of_a_person_is_the_keyframe_of_a_track_made_here_over_a_filled_box() -> None:
    person = Label("cat", bbox=[0.5, 0.5, 0.2, 0.2], track=7)
    per = {1: [_box(0.1)], 2: [_box(0.2, interpolated=True), person], 3: [_box(0.3)]}
    made: list[dict] = []
    assert tracks.write_tracks(made, per, {"cat": 4}, FRAMES) == {1: [], 2: [], 3: []}
    (track,) = made
    assert [s["frame"] for s in track["shapes"] if not s["outside"]] == [1, 2, 3]
    assert tracks.track_frames(track, 6)[2][0]["points"] == pytest.approx([50, 50, 70, 70])


def test_4607_the_box_of_a_person_is_the_keyframe_of_a_cvat_track_over_a_filled_box() -> None:
    track = {"id": 42, "label_id": 4, "frame": 0, "shapes": [kf(0, [0, 0, 20, 20]), kf(4, [40, 0, 60, 20])]}
    filled = Label("cat", bbox=[0.2, 0.0, 0.2, 0.2], track=42, interpolated=True)
    person = Label("cat", bbox=[0.5, 0.5, 0.2, 0.2], track=42)
    assert tracks.write_tracks([track], {2: [filled, person]}, {"cat": 4}, FRAMES) == {2: []}
    shown = tracks.track_frames(track, 6)
    assert shown[2][0]["points"] == pytest.approx([50, 50, 70, 70]) and shown[2][1], "a keyframe"


def test_4607_a_person_box_and_a_filled_box_of_one_track_come_back_as_one_tracked_box(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10])], nframes=4)
    person = Label("cat", bbox=[0.5, 0.5, 0.2, 0.2], track=43)
    updates = {
        f"{tid}:1": [_box(0.1, track=43)],
        f"{tid}:2": [_box(0.2, track=43, interpolated=True), person],
        f"{tid}:3": [_box(0.3, track=43)],
    }
    CvatRemote().write(SETTINGS, str(pid), project(), updates)
    assert cvat.tasks[tid]["ann"]["shapes"] == []  # nothing loose
    seen = CvatRemote().items(SETTINGS, str(pid), project().task)
    (box,) = [lb for lb in seen[2].labels if lb.track != 42]
    assert box.bbox == pytest.approx([0.5, 0.5, 0.2, 0.2]) and box.track is not None and not box.interpolated


def test_4606_boxes_filled_after_the_last_keyframe_of_a_track_made_here_are_no_keyframes() -> None:
    per = {0: [_box(0.0)], 1: [_box(0.1, interpolated=True)], 2: [_box(0.2)]}
    per |= {f: [_box(0.2, interpolated=True)] for f in (3, 4)}  # CVAT holds keyframe 2 until the outside
    made: list[dict] = []
    assert tracks.write_tracks(made, per, {"cat": 4}, FRAMES) == {f: [] for f in range(5)}
    (track,) = made
    assert [(s["frame"], s["outside"]) for s in track["shapes"]] == [(0, False), (2, False), (5, True)]
    shown = tracks.track_frames(track, 6)
    assert sorted(shown) == [0, 1, 2, 3, 4] and not shown[4][1]
    assert shown[4][0]["points"] == pytest.approx([20, 10, 40, 30])


def test_4606_a_box_filled_after_the_last_keyframe_comes_back_interpolated(cvat: FakeCvat) -> None:
    pid, tid = tracked(cvat, [kf(0, [0, 0, 10, 10])], nframes=4)
    updates = {
        f"{tid}:1": [_box(0.5, track=43)],
        f"{tid}:2": [_box(0.5, track=43, interpolated=True)],
    }
    CvatRemote().write(SETTINGS, str(pid), project(), updates)
    new = next(t for t in cvat.tasks[tid]["ann"]["tracks"] if t["id"] != 42)
    assert [(s["frame"], s["outside"]) for s in new["shapes"]] == [(1, False), (3, True)]
    seen = CvatRemote().items(SETTINGS, str(pid), project().task)
    (box,) = [lb for lb in seen[2].labels if lb.track == new["id"]]
    assert box.bbox == pytest.approx([0.5, 0.1, 0.2, 0.2]) and box.interpolated
