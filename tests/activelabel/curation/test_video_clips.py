import numpy as np
import pytest

from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.curation import video_clips
from activelabel.images.manifest import ImageRecord
from activelabel.labels.model import Label


def frame(n, video="v", status=ACTIVE, phash="", issues=(), reason="", time=None):
    return ImageRecord(
        id=f"{video}{n}",
        name=f"{video}/frame_{n:06d}.jpg",
        file="x",
        width=4,
        height=4,
        size_bytes=1,
        added="",
        status=status,
        phash=phash,
        issues=list(issues),
        excluded_reason=reason,
        video=video,
        frame=n,
        time=time,
    )


def scenes(frames_per_scene=(4, 3, 5)):
    """Embeddings: every scene is one direction, so only the scene borders are far apart."""
    rows = []
    for scene, count in enumerate(frames_per_scene):
        for k in range(count):
            vector = np.zeros(4)
            vector[scene] = 1.0
            vector[3] += 0.001 * k
            rows.append(vector)
    return list(range(len(rows))), rows


def test_group_by_video_orders_frames_and_skips_images_of_no_video():
    photo = frame(0, video="")
    records = [frame(5), photo, frame(1), frame(3, video="w"), frame(2)]
    groups = video_clips.group_by_video(records)
    assert list(groups) == ["v", "w"]
    assert [f.frame for f in groups["v"]] == [1, 2, 5]


def test_frames_without_a_position_go_last():
    unknown = frame(0)
    unknown.frame = None
    ordered = video_clips.group_by_video([unknown, frame(9)])["v"]
    assert [f.id for f in ordered] == ["v9", "v0"]


def test_clips_follow_the_scenes_of_the_embeddings():
    ids, rows = scenes()
    frames = [frame(n) for n in ids]
    vectors = {f.id: rows[n] for n, f in enumerate(frames)}
    basis, threshold, clips = video_clips.clips_of(frames, vectors)
    assert basis == video_clips.EMBEDDINGS and threshold == video_clips.DEFAULT_DISTANCE[basis]
    assert [len(c.ids) for c in clips] == [4, 3, 5]
    assert [(c.first, c.last) for c in clips] == [(0, 3), (4, 6), (7, 11)]


def test_a_larger_distance_merges_clips():
    ids, rows = scenes()
    frames = [frame(n) for n in ids]
    vectors = {f.id: rows[n] for n, f in enumerate(frames)}
    _, _, clips = video_clips.clips_of(frames, vectors, distance=1.0)
    assert len(clips) == 1


def test_the_hash_is_used_when_a_frame_has_no_embedding():
    hashes = ["0" * 16] * 3 + ["f" * 16] * 3
    frames = [frame(n, phash=h) for n, h in enumerate(hashes)]
    basis, _, clips = video_clips.clips_of(frames, {"v0": np.ones(3)})
    assert basis == video_clips.HASHES
    assert [len(c.ids) for c in clips] == [3, 3]


def test_without_any_signal_a_video_is_one_clip():
    frames = [frame(n) for n in range(5)]
    basis, _, clips = video_clips.clips_of(frames, {})
    assert basis == video_clips.NO_BASIS and len(clips) == 1
    assert video_clips.clips_of([], {})[2] == []
    assert len(video_clips.clips_of(frames[:1], {})[2]) == 1


def test_thin_keeps_every_nth_and_always_the_first():
    ids = [str(n) for n in range(10)]
    assert video_clips.thin(ids, 3) == ["0", "3", "6", "9"]
    assert video_clips.thin(ids, 1) == ids
    assert video_clips.thin(ids, 100) == ["0"]
    assert video_clips.thin([], 3) == []


def test_thin_by_uniqueness_keeps_the_most_unique_of_each_block():
    ids = ["a", "b", "c", "d", "e"]
    scores = {"a": 0.1, "b": 0.9, "c": 0.2, "d": 0.5, "e": 0.5}
    assert video_clips.thin(ids, 2, scores, "unique") == ["b", "d", "e"]
    assert video_clips.thin(ids, 2, {}, "unique") == ["a", "c", "e"]  # no scores: by step


def test_plan_thin_works_on_active_frames_of_the_chosen_clip_only():
    ids, rows = scenes((6, 6))
    frames = [frame(n) for n in ids]
    frames[1].status = EXCLUDED
    vectors = {f.id: rows[n] for n, f in enumerate(frames)}
    _, _, clips = video_clips.clips_of(frames, vectors)
    keep, drop = video_clips.plan_thin(frames, clips, {}, 2, clip=0)
    assert keep == ["v0", "v3", "v5"] and drop == ["v2", "v4"]
    keep_all, drop_all = video_clips.plan_thin(frames, clips, {}, 3)
    assert keep_all == ["v0", "v4", "v6", "v9"] and len(drop_all) == 7


def test_thinned_lists_only_the_frames_excluded_by_thinning():
    ids, rows = scenes((3, 3))
    frames = [
        frame(0, status=EXCLUDED, reason=video_clips.THIN_REASON),
        frame(1, status=EXCLUDED, reason="blurry"),
        frame(2),
        frame(3, status=EXCLUDED, reason=video_clips.THIN_REASON),
        frame(4),
        frame(5),
    ]
    vectors = {f.id: rows[n] for n, f in enumerate(frames)}
    _, _, clips = video_clips.clips_of(frames, vectors)
    assert video_clips.thinned(frames, clips) == ["v0", "v3"]
    assert video_clips.thinned(frames, clips, clip=1) == ["v3"]


def test_analyse_counts_per_clip_and_per_video():
    ids, rows = scenes((3, 2))
    frames = [frame(n, issues=["near_duplicate"] if n == 1 else ()) for n in ids]
    frames[4].status = EXCLUDED
    vectors = {f.id: rows[n] for n, f in enumerate(frames)}
    scores = {"v0": 1.0, "v1": 0.2, "v3": 0.6}
    result = video_clips.analyse(frames, vectors, scores)
    assert (result["active"], result["excluded"], result["near_duplicates"]) == (4, 1, 1)
    assert result["uniqueness"] == pytest.approx(0.6)
    first, second = result["clips"]
    assert (first["image"], second["image"]) == ("v0", "v3")
    assert (first["count"], first["near_duplicates"], first["uniqueness"]) == (3, 1, 0.6)
    assert (second["active"], second["excluded"], second["uniqueness"]) == (1, 1, 0.6)
    assert [row["clip"] for row in result["frames"]] == [0, 0, 0, 1, 1]
    assert result["frames"][0]["uniqueness"] == 1.0 and result["frames"][2]["uniqueness"] is None


def test_analyse_of_a_video_without_scores_has_no_mean():
    result = video_clips.analyse([frame(0), frame(1)], {}, {})
    assert result["uniqueness"] is None and result["clips"][0]["uniqueness"] is None


def box(cls, score=None):
    return Label(cls, bbox=[0.1, 0.1, 0.2, 0.2], score=score)


def test_object_clips_are_runs_of_consecutive_active_frames_per_class():
    frames = [frame(n, time=n / 2) for n in range(7)]
    frames[3].status = EXCLUDED  # left out: frames 2 and 4 are consecutive
    labels = {
        "v0": [box("car"), box("car")],
        "v1": [box("car"), box("person", 0.7)],
        "v2": [box("person")],
        "v3": [box("car")],
        "v4": [box("person", 0.9)],
        "v6": [box("car"), Label("speed", value=3.0)],  # a regression value is not an object
    }
    clips = video_clips.object_clips(frames, labels)
    assert [(c.label, c.ids) for c in clips] == [
        ("car", ["v0", "v1"]),
        ("person", ["v1", "v2", "v4"]),
        ("car", ["v6"]),
    ]
    car, person, _ = clips
    assert (car.first, car.last, car.start, car.objects, car.preannotations) == (0, 1, 0.0, 3, 0)
    assert (person.objects, person.preannotations) == (3, 2)
    assert person.row() == {
        "label": "person", "ids": ["v1", "v2", "v4"], "image": "v1", "first": 1, "last": 4, "start": 0.5,
        "count": 3, "objects": 3, "preannotations": 2,
    }  # fmt: skip


def test_object_clips_of_any_class_join_the_classes():
    frames = [frame(n) for n in range(5)]
    labels = {"v0": [box("car")], "v1": [box("person")], "v3": [box("dog")]}
    clips = video_clips.object_clips(frames, labels, by_class=False)
    assert [(c.label, c.ids, c.objects) for c in clips] == [
        (video_clips.ANY_CLASS, ["v0", "v1"], 2),
        (video_clips.ANY_CLASS, ["v3"], 1),
    ]
    assert video_clips.object_clips(frames, {}) == []
