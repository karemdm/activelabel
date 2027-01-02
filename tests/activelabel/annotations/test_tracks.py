import re
from pathlib import Path

from activelabel.annotations.tracks import (
    CVAT_ID_MAX,
    between,
    fill_plan,
    keyframes,
    next_track,
    summaries,
    with_fill,
)
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label

A = [0.0, 0.0, 0.2, 0.2]
B = [0.4, 0.2, 0.2, 0.4]


def record(image_id, video="v", frame=0, time=0.0):
    return ImageRecord(image_id, f"{image_id}.jpg", "", 10, 10, 1, "", video=video, frame=frame, time=time)


def key(label="cat", bbox=A, track=1):
    return Label(label, bbox=bbox, track=track)


def test_interpolation_is_linear_between_keyframes_of_one_class():
    assert between(A, B, 0.5) == [0.2, 0.1, 0.2, 0.3]
    order = ["f0", "f1", "f2", "f3", "f4", "f5"]
    images = {
        "f0": [key()],
        "f1": [Label("cat", bbox=[0.9, 0.9, 0.1, 0.1], track=1, interpolated=True)],
        "f3": [key(bbox=B)],
        "f5": [key(label="dog", bbox=A)],
    }
    assert [place for place, _ in keyframes(order, images, 1)] == [0, 3, 5]
    plan = fill_plan(order, images, 1)
    assert sorted(plan) == ["f1", "f2"], "keyframes of different classes leave the frames between them out"
    assert plan["f1"] == ("cat", between(A, B, 1 / 3))


def test_the_tracks_of_a_video_are_summed_up_with_the_next_free_number():
    order = ["f0", "f1", "f2"]
    images = {
        "f0": [key(), key(track=9)],
        "f1": [Label("cat", bbox=A, track=1, interpolated=True)],
        "f2": [key()],
    }
    found = summaries(order, images, {"f0": 0, "f1": 5, "f2": 10})
    assert [(s.track, s.label, s.keyframes, s.filled) for s in found] == [
        (1, "cat", (0, 10), 1),
        (9, "cat", (0,), 0),
    ]
    assert next_track(images) == CVAT_ID_MAX + 1, "9 and 1 are CVAT ids"
    assert next_track({}) == CVAT_ID_MAX + 1


def test_4424_a_track_made_here_takes_a_number_no_cvat_track_can_have():
    mine = CVAT_ID_MAX + 3
    images = {"f0": [key(track=CVAT_ID_MAX), key(track=mine)], "f1": [key(track=7)]}
    assert next_track(images) == mine + 1


def test_a_fill_replaces_the_old_interpolated_box_and_never_touches_a_keyframe_or_a_suggestion():
    old = Label("cat", bbox=B, track=1, interpolated=True)
    other = Label("dog", bbox=A)
    new = with_fill([other, old], 1, ("cat", A))
    assert new == [other, Label("cat", bbox=A, track=1, interpolated=True)]
    assert with_fill([other, old], 1, None) == [other], "an old interpolated box goes"
    assert with_fill([other], 1, None) is None, "nothing to change"
    assert with_fill([key()], 1, ("cat", B)) is None, "a keyframe is never replaced"
    assert with_fill([Label("cat", bbox=A, score=0.5)], 1, ("cat", B)) is None, (
        "a suggestion waits for review"
    )


def test_4461_the_annotator_numbers_local_tracks_from_the_same_base():
    """box_tracks.js names a track "new 1" from ``LOCAL_TRACK_BASE``: the first number given here."""
    script = Path(__file__).resolve().parents[3] / "src/activelabel/web/static/js/cv/annotator/box_tracks.js"
    found = re.search(r"export const LOCAL_TRACK_BASE = 2 \*\* (\d+);", script.read_text(encoding="utf-8"))
    assert found and 2 ** int(found.group(1)) == CVAT_ID_MAX + 1 == next_track({})
