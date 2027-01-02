"""Videos cut into segments with gaps."""

import random

import pytest
from dataset_cases import (
    FPS,
    HOLDOUT,
    balanced,
    build,
    gap_violations,
    part_of,
    plan,
    segments_of,
    tasks_of,
    timeline_videos,
    video_case,
)

from activelabel.core.storage import write_json
from activelabel.datasets.video_gaps import MAX_GAP_SHARE, fit_gaps, gap_ids, video_meta
from activelabel.images.curation_record import curation_path
from activelabel.workspace.tasks_store import ImageTask


def test_a_damaged_video_store_is_logged_and_fps_comes_from_the_tasks(tmp_path, caplog):
    (tmp_path / "videos.json").write_text("{not json", encoding="utf-8")
    task = ImageTask(1, "Clip", "2026-01-01T00:00:00", source={"video": "v1", "fps": 25})
    with caplog.at_level("WARNING", logger="activelabel.datasets.video_gaps"):
        names, fps = video_meta(tmp_path, [task])
    assert names == {} and fps == {"v1": 25.0}
    assert "Video store" in caplog.text and "damaged" in caplog.text


def test_video_frames_never_split(tmp_path):
    videos = {f"i{k:03d}": "v1" for k in range(0, 8)} | {f"i{k:03d}": "v2" for k in range(50, 58)}
    pdir, project = build(tmp_path, balanced(60), videos=videos)
    for seed in range(5):
        where = part_of(plan(pdir, project, seed=seed))
        assert len({where[f"i{k:03d}"] for k in range(0, 8)}) == 1
        assert len({where[f"i{k:03d}"] for k in range(50, 58)}) == 1


def test_big_video_is_cut_into_spread_segments(tmp_path):
    pdir, project = video_case(tmp_path)
    whole = plan(pdir, project, videos="whole")
    assert whole.sizes()["val"] < 3
    p = plan(pdir, project)
    sizes = p.sizes()
    assert sizes["val"] >= 5 and sizes["test"] >= 2 and sizes["train"] > sizes["val"]
    (video,) = p.videos
    assert video["split"] and video["frames"] == 50 and len(video["segments"]) == 10
    assert video["name"] == "v1" and {s["part"] for s in video["segments"]} == {"train", "val", "test"}
    for part in ("val", "test"):
        found = segments_of(p, part)
        assert found
        for before, after in zip(found, found[1:], strict=False):
            assert after["first_frame"] - before["last_frame"] > 5  # far apart: whole segments between
    info = [w for w in p.warnings if w["code"] == "video_split"]
    assert len(info) == 1 and info[0]["segments"] == 10 and info[0]["parts"] == ["val", "test"]
    assert info[0]["gap"] == video["gap"] > 0
    assert p.preview()["videos"] == p.videos


def test_gap_frames_are_left_out_and_counted(tmp_path):
    pdir, project = video_case(tmp_path)  # 2 fps: a gap of 1 s = 2 frames, shrunk in this short clip
    p = plan(pdir, project, gap_seconds=1.0)
    (video,) = p.videos
    reach = round(video["gap_seconds"] * 2)  # the gap used, in frames
    assert 1 <= reach <= 2
    where = part_of(p)
    frames = {k: f"f{k:02d}" for k in range(50)}
    protected = [n for n, i in frames.items() if where.get(i) in ("val", "test")]
    expected = {
        n
        for n, i in frames.items()
        if i not in where or where[i] == "train"
        if any(abs(n - m) <= reach for m in protected)
    }
    left_out = {n for n, i in frames.items() if i not in where}
    assert left_out and left_out <= expected
    assert len(left_out) == video["gap"] == p.stats["gap"]
    assert not [i for i in p.labels if i not in where]
    assert sum(p.sizes().values()) == 52 - video["gap"]
    for n, i in frames.items():  # no train frame left within the gap of a val/test frame
        if where.get(i) == "train":
            assert all(abs(n - m) > reach for m in protected)
    none = plan(pdir, project, gap_seconds=0)
    assert none.videos[0]["gap"] == 0 and sum(none.sizes().values()) == 52
    assert (
        none.stats["gap"] == 0 and sum(len(v) for v in none.parts.values()) == 52
    )  # 0 = off: no frame dropped


def test_short_clips_keep_the_requested_split_with_a_smaller_gap(tmp_path):
    spec = {f"v{v}f{f:03d}": ["a"] for v in range(2) for f in range(100)}
    videos = {i: i[:2] for i in spec}
    pdir, project = build(tmp_path, spec, videos=videos, fps=10)  # two clips of 10 s at 10 fps
    p = plan(pdir, project, gap_seconds=0.5, train=70, val=20, test=10)
    sizes = p.sizes()
    assert p.stats["gap"] <= 2 * MAX_GAP_SHARE * 100  # a small share of the frames, not most of train
    assert sizes["train"] / sum(sizes.values()) >= 0.6
    for video in p.videos:
        assert video["split"] and 0.1 - 1e-9 <= video["gap_seconds"] < 0.5 and video["gap"] <= 10
    assert gap_violations(p, videos) == 0


def test_a_long_video_keeps_the_requested_gap(tmp_path):
    spec = {f"v0f{f:04d}": ["a"] for f in range(1200)} | {"x1": ["a"], "x2": ["b"]}
    videos = {i: "v0" for i in spec if i.startswith("v0")}
    pdir, project = build(tmp_path, spec, videos=videos, fps=10)  # 2 min: the gap is a small share
    (video,) = plan(pdir, project, gap_seconds=0.5).videos
    assert video["split"] and video["gap_seconds"] == 0.5 and video["gap"] <= MAX_GAP_SHARE * 1200


def test_fit_gaps_shrinks_to_the_largest_gap_within_the_share_and_never_below_one_frame():
    ids = [f"f{k:02d}" for k in range(20)]
    times = {i: k * 1.0 for k, i in enumerate(ids)}
    guards = [({"f05", "f15"}, set(ids) - {"f05", "f15"})]
    one = fit_gaps({"v": ids}, times, guards, {"v": 1.0})
    assert one == {"v": 1.0}  # 4 frames of 20: over 10%, but never below one frame
    wide = fit_gaps({"v": ids}, times, [({"f10"}, set(ids) - {"f10"})], {"v": 3.0})
    assert wide == {"v": 1.0}  # 3 s drops 6 frames of 20, 1 s drops 2 = 10%
    assert fit_gaps({"v": ids}, times, guards, {"v": 0.0}) == {"v": 0.0}  # off stays off
    assert fit_gaps({"v": ids}, {}, guards, {"v": 2.0}) == {"v": 2.0}  # no times: nothing to measure


def test_frames_without_time_get_a_gap_of_one_frame_in_frame_order(tmp_path):
    pdir, project = video_case(tmp_path, fps=None)  # frames without time: the gap is one frame, by order
    p = plan(pdir, project, gap_seconds=1.0)
    (video,) = p.videos
    assert video["split"] and video["gap_seconds"] == 0.0 and video["gap"] > 0
    where = part_of(p)
    frames = {k: f"f{k:02d}" for k in range(50)}
    protected = [n for n, i in frames.items() if where.get(i) in ("val", "test")]
    for n, i in frames.items():  # no train frame directly next to a val/test frame
        if where.get(i) == "train":
            assert all(abs(n - m) > 1 for m in protected)
    assert len({i for i in frames.values() if i not in where}) == video["gap"] == p.stats["gap"]
    assert any(w["code"] == "video_parts_shared" for w in p.warnings)  # still the same scene on both sides
    off = plan(pdir, project, gap_seconds=0)
    assert off.videos[0]["gap"] == 0 and sum(off.sizes().values()) == 52


def test_gap_ids_by_order_drops_only_droppable_neighbours():
    ids = [f"f{k}" for k in range(6)]
    out = gap_ids({"v": ids}, {}, {"f2"}, {"f0", "f1", "f3", "f5"}, {}, {"v"})
    assert out == {"v": {"f1", "f3"}}


def test_whole_mode_keeps_the_video_together(tmp_path):
    pdir, project = video_case(tmp_path)
    p = plan(pdir, project, videos="whole")
    where = part_of(p)
    assert len({where[f"f{k:02d}"] for k in range(50)}) == 1
    assert p.videos[0]["split"] is False and p.videos[0]["segments"] == [] and p.videos[0]["gap"] == 0
    assert not [w for w in p.warnings if w["code"] == "video_split"] and "gap" not in p.stats
    assert any(w["code"] == "ratio_drift" for w in p.warnings)


def test_auto_keeps_videos_whole_when_proportions_are_reached(tmp_path):
    videos = {f"i{k:03d}": "v1" for k in range(0, 8)} | {f"i{k:03d}": "v2" for k in range(50, 58)}
    pdir, project = build(tmp_path, balanced(60), videos=videos, fps=5)
    p = plan(pdir, project)
    assert [v["split"] for v in p.videos] == [False, False]
    assert plan(pdir, project, videos="whole").parts == p.parts


def test_near_duplicates_inside_a_video_do_not_glue_segments(tmp_path):
    pdir, project = video_case(tmp_path)
    chain = {f"f{k:02d}": f"f{k - 1:02d}" for k in range(1, 50)}  # every frame looks like the previous
    chain["x1"] = "f10"  # a link to another image still groups
    write_json(curation_path(pdir), {"duplicate_of": chain})
    p = plan(pdir, project)
    assert p.videos[0]["split"] and p.sizes()["val"] >= 5 and p.sizes()["test"] >= 2
    where = part_of(p)
    if "f10" in where:
        assert where["x1"] == where["f10"]
    whole = plan(pdir, project, videos="whole")
    assert len({v for i, v in part_of(whole).items() if i.startswith("f") or i == "x1"}) == 1


def test_kfold_with_a_split_video(tmp_path):
    pdir, project = video_case(tmp_path)
    p = plan(pdir, project, kfold=3, split={"train": 0, "val": 0, "test": 10}, gap_seconds=0)
    assert p.folds is not None and all(len(f) >= 5 for f in p.folds) and p.parts["test"]
    (video,) = p.videos
    assert video["split"]
    for n in range(3):
        found = [s for s in video["segments"] if s.get("fold") == n]
        assert len(found) >= 2
        for before, after in zip(found, found[1:], strict=False):
            assert after["first_frame"] - before["last_frame"] > 1  # a neighbor belongs to another part
    info = next(w for w in p.warnings if w["code"] == "video_split")
    assert info["parts"] == ["test", "fold"]
    # only one video and five folds: whole cannot even be built, auto cuts the video
    pdir2, project2 = video_case(tmp_path / "k", frames=40)
    options = {"kfold": 5, "split": {"train": 0, "val": 0, "test": 0}}
    assert plan(pdir2, project2, **options).folds is not None
    with pytest.raises(ValueError, match="folds"):
        plan(pdir2, project2, videos="whole", **options)


def test_cut_video_is_reported_when_every_segment_is_glued_to_another_image(tmp_path):
    frames = {f"f{k:02d}": ["a"] for k in range(50)}
    glue = {f"y{k}": ["a"] for k in range(10)}
    pdir, project = build(tmp_path, frames | glue, videos=dict.fromkeys(frames, "v1"), fps=2)
    links = {f"y{k}": f"f{5 * k:02d}" for k in range(10)}  # each 5-frame segment meets a still image
    write_json(curation_path(pdir), {"duplicate_of": links})
    p = plan(pdir, project)
    (video,) = p.videos
    where = part_of(p)
    assert len({where[i] for i in frames if i in where}) > 1  # the video really is in several parts
    assert video["split"] and len(video["segments"]) == 10
    assert [w for w in p.warnings if w["code"] == "video_split"]
    assert p.stats["gap"] == video["gap"]


@pytest.mark.parametrize("count", (1, 2))
def test_few_videos_are_cut_into_spaced_class_balanced_segments(tmp_path, count):
    missing = 0
    for seed in range(6):
        spec, videos = timeline_videos(random.Random(seed), count)
        pdir, project = build(tmp_path / f"s{seed}", spec, videos=videos, fps=FPS)
        p = plan(pdir, project, seed=seed)
        assert p.parts == plan(pdir, project, seed=seed).parts  # deterministic
        assert p.videos[0]["split"]
        assert gap_violations(p, videos) == 0
        for v in p.videos:
            held = [s for s in v["segments"] if s["part"] in ("val", "test")]
            if len(held) >= 2:
                assert len({3 * s["first_frame"] // v["frames"] for s in held}) >= 2, v  # not one stretch
        missing += sum(
            1 for part in HOLDOUT for c in ("a", "b", "c", "rare") if c not in p.stats[part]["objects"]
        )
        assert any(w["code"] == "video_parts_shared" for w in p.warnings)
        assert {"a", "b", "c", "rare"} <= set(p.stats["train"]["objects"])  # training keeps every class
    assert missing <= 3  # of 6 x 3 x 4 (part, class) pairs


def test_enough_videos_stay_whole(tmp_path):
    spec: dict[str, list[str]] = {}
    videos: dict[str, str] = {}
    for v in range(30):
        for f in range(10):
            spec[f"v{v}f{f:03d}"] = [("a", "b", "c")[v % 3]]
            videos[f"v{v}f{f:03d}"] = f"v{v}"
    pdir, project = build(tmp_path, spec, videos=videos, fps=FPS)
    p = plan(pdir, project)
    assert not any(v["split"] for v in p.videos) and p.parts == plan(pdir, project, videos="whole").parts
    assert not [w for w in p.warnings if w["code"] in ("video_parts_shared", "class_missing")]


def test_only_the_videos_holding_a_lacking_class_are_cut(tmp_path):
    spec: dict[str, list[str]] = {}
    videos: dict[str, str] = {}
    for v in range(30):
        for f in range(60 if v == 0 else 10):  # video 0 is the only one with the rare class
            spec[f"v{v}f{f:03d}"] = ["rare" if v == 0 and f % 2 else ("a", "b", "c")[v % 3]]
            videos[f"v{v}f{f:03d}"] = f"v{v}"
    pdir, project = build(tmp_path, spec, videos=videos, fps=FPS)
    p = plan(pdir, project)
    assert [v["video"] for v in p.videos if v["split"]] == ["v0"]
    assert all("rare" in p.stats[part]["objects"] for part in HOLDOUT)
    whole = plan(pdir, project, videos="whole")
    assert sum("rare" in whole.stats[part]["objects"] for part in HOLDOUT) == 1
    assert gap_violations(p, videos) == 0


def test_gap_grows_to_the_frame_interval_and_the_near_duplicates(tmp_path):
    spec = {f"v0f{f:03d}": ["a"] for f in range(900)} | {"x1": ["a"], "x2": ["b"]}
    videos = {i: "v0" for i in spec if i.startswith("v0")}
    pdir, project = build(tmp_path, spec, videos=videos, fps=1)  # one frame per second, 15 min
    (video,) = plan(pdir, project).videos
    assert video["split"] and video["gap_seconds"] == 1.0  # at least the next frame
    write_json(curation_path(pdir), {"duplicate_of": {"v0f010": "v0f014", "v0f050": "v0f053"}})
    assert plan(pdir, project).videos[0]["gap_seconds"] == 4.0  # the longest near-duplicate span
    write_json(curation_path(pdir), {"duplicate_of": {"v0f000": "v0f890"}})
    wide = plan(pdir, project).videos[0]
    assert wide["gap_seconds"] <= 89.9  # at most a tenth of 899 s...
    assert wide["gap"] <= MAX_GAP_SHARE * 900  # ...then within the share of the frames
    assert plan(pdir, project, gap_seconds=0).stats["gap"] == 0


def test_group_by_task_keeps_a_big_video_whole(tmp_path):
    videos = {f"i{k:03d}": "v1" for k in range(0, 80)}
    rest = [[i for i in chunk if i not in videos] for chunk in tasks_of(5)]
    pdir, project = build(tmp_path, balanced(), videos=videos, tasks=[list(videos), *rest])
    p = plan(pdir, project, group_by="task")
    assert len({part_of(p)[i] for i in videos}) == 1
    assert not any(v["split"] for v in p.videos)
    auto = plan(pdir, project)
    assert any(v["split"] for v in auto.videos)  # without grouping the same video is cut
