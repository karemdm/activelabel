"""Tests of the tracks of the suggestions of a model on the frames of a video (#4467).

Ported from ``tests/continuous_learning/labeling/test_suggestion_tracks.py`` of Continuous Learning.
"""

from activelabel.annotations import review
from activelabel.annotations.suggestion_tracks import (
    frame_links,
    kept_track,
    link_plan,
    link_suggestions,
    linkable,
    tracked_objects,
    with_tracks,
)
from activelabel.annotations.tracks import CVAT_ID_MAX, summaries
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

NEW = CVAT_ID_MAX + 1  # the first track made here


def guess(x: float, name: str = "cat", track: int | None = None) -> Label:
    """A suggested box at ``x``."""
    return Label(name, bbox=[x, 0.1, 0.2, 0.2], score=0.9, model="m1", track=track)


def frame(image_id: str, number: int, video: str = "v1", time: float | None = None) -> ImageRecord:
    """A frame of a video."""
    return ImageRecord(image_id, f"{image_id}.jpg", f"images/{image_id}.jpg", 64, 48, 1, "2026-01-01",
                       video=video, frame=number, time=time)  # fmt: skip


def test_only_a_suggested_box_is_linkable_and_only_a_reviewed_box_with_a_track_is_held() -> None:
    person = Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], track=4)
    assert linkable(guess(0.1)) and not linkable(person) and not linkable(Label("cat", score=0.9))
    assert tracked_objects([person, guess(0.1, track=9), Label("cat", bbox=[0, 0, 1, 1])]) == [(4, person)]


def test_greedy_links_take_the_best_overlap_first_and_never_share_a_track() -> None:
    before = [(1, guess(0.10)), (2, guess(0.15))]
    now = [guess(0.14), guess(0.60), guess(0.11, "dog")]
    assert frame_links(before, now, set()) == {0: 2}  # best overlap; far box and other class stay out
    assert frame_links(before, now, {2}) == {0: 1}  # a track a reviewed box of the frame holds is never given
    assert frame_links([(1, guess(0.1))], [guess(0.1), guess(0.11)], set()) == {0: 1}  # one side once


def test_a_plan_links_consecutive_frames_and_numbers_new_tracks_from_the_first_free() -> None:
    images = {
        "f1": [Label("cat", bbox=[0.1, 0.1, 0.2, 0.2], track=7), guess(0.6)],
        "f2": [guess(0.12), guess(0.62)],
        "f4": [guess(0.64)],  # f3 has nothing: the track is cut
    }
    plan, fresh = link_plan(["f1", "f2", "f3", "f4"], images, NEW)
    assert plan == {"f1": {1: NEW}, "f2": {0: 7, 1: NEW}, "f4": {0: NEW + 1}}
    assert fresh == NEW + 2


def test_tracks_are_set_by_place_and_a_label_not_planned_stays_as_it_is() -> None:
    labels = [guess(0.1), Label("cat", bbox=[0.5, 0.5, 0.1, 0.1], track=3)]
    out = with_tracks(labels, {0: NEW})
    assert out[0].track == NEW and out[1] is labels[1]
    assert with_tracks(out, {0: NEW})[0] is out[0]


def test_linking_follows_the_frame_order_of_each_video_and_never_takes_a_cvat_id() -> None:
    images = {
        "b": [guess(0.12)],  # frame 2
        "a": [guess(0.10)],  # frame 1
        "x": [guess(0.10)],  # another video
        "i": [guess(0.10)],  # an image of no video
        "p": [Label("cat", bbox=[0.5, 0.5, 0.1, 0.1], track=NEW + 4)],  # a track made here by a person
    }
    records = [frame("b", 2), frame("a", 1), frame("x", 1, "v2"), ImageRecord("i", "i", "i", 1, 1, 1, "")]
    records.append(frame("p", 9, "v3"))
    changed = link_suggestions(images, records, Task.DETECTION)
    assert sorted(changed) == ["a", "b", "x"]
    assert images["a"][0].track == images["b"][0].track == NEW + 5  # after the track of the person
    assert images["x"][0].track == NEW + 6 and images["i"][0].track is None
    assert link_suggestions(images, records, Task.DETECTION) == []  # linking again changes nothing
    assert summaries(["a", "b"], images, {"a": 1, "b": 2}) == []  # a suggestion is no keyframe


def test_4479_only_the_videos_asked_for_are_linked_and_the_others_stay_as_they_are() -> None:
    images = {"a": [guess(0.10)], "b": [guess(0.12)], "x": [guess(0.10, track=NEW + 9)], "y": [guess(0.1)]}
    records = [frame("a", 1), frame("b", 2), frame("x", 1, "v2"), frame("y", 2, "v2")]
    assert sorted(link_suggestions(images, records, Task.DETECTION, {"v1"})) == ["a", "b"]
    assert images["a"][0].track == images["b"][0].track == NEW + 10  # after the track of the other video
    assert images["x"][0].track == NEW + 9 and images["y"][0].track is None  # not linked


def test_4479_a_pending_suggestion_keeps_its_track_from_one_chunk_to_the_next() -> None:
    records = [frame("a", 1), frame("b", 2), frame("c", 3), frame("d", 4)]
    images = {"c": [guess(0.5)], "d": [guess(0.52)]}  # the first chunk wrote frames 3 and 4
    link_suggestions(images, records, Task.DETECTION, {"v1"})
    assert images["c"][0].track == images["d"][0].track == NEW
    images["a"] = [guess(0.1)]  # the next chunk writes frame 1, earlier in the video
    assert link_suggestions(images, records, Task.DETECTION, {"v1"}) == ["a"]
    assert images["c"][0].track == images["d"][0].track == NEW  # the same number as before
    assert images["a"][0].track == NEW + 1


def test_a_left_over_suggestion_gives_up_a_track_another_box_holds() -> None:
    person = Label("cat", bbox=[0.5, 0.5, 0.1, 0.1], track=NEW)
    images = {
        "a": [guess(0.1, track=NEW), guess(0.7, track=NEW + 3)],
        "b": [person],
        "c": [guess(0.4, track=NEW + 3)],  # overlaps nothing of frame 1
    }
    records = [frame("a", 1), frame("b", 1, "v2"), frame("c", 3)]
    link_suggestions(images, records, Task.DETECTION)
    assert [lb.track for lb in images["a"]] == [NEW + 4, NEW + 3]  # a person holds NEW; NEW + 3 is kept
    assert images["c"][0].track == NEW + 5  # not linked, and NEW + 3 is taken already


def test_only_a_detection_is_linked() -> None:
    images = {"a": [guess(0.1)], "b": [guess(0.1)]}
    assert link_suggestions(images, [frame("a", 1), frame("b", 2)], Task.SEGMENTATION) == []
    assert images["a"][0].track is None


def test_an_accepted_suggestion_keeps_its_track_unless_a_reviewed_box_of_the_frame_holds_it() -> None:
    held = Label("cat", bbox=[0.5, 0.5, 0.1, 0.1], track=5)
    assert kept_track(guess(0.1, track=NEW), [held]) == NEW
    assert kept_track(guess(0.1, track=5), [held]) is None
    assert kept_track(guess(0.1), []) is None
    out = review.accepted([guess(0.1, track=NEW), guess(0.3, track=5), held], [True, True, False])
    assert [lb.track for lb in out] == [NEW, None, 5]
