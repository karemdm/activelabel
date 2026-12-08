import json
import math
import random
from collections import Counter

import pytest

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.curation.issues import curation_path
from activelabel.curation.similarity import SimilarityStore
from activelabel.datasets import (
    MAX_SEED,
    DatasetStore,
    Group,
    assign,
    build_groups,
    group_bonds,
    map_groups,
    parse_options,
    plan_split,
    regression_strata,
    value_bins,
)
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.labels.model import AnnotationSet, Label, load_annotations, save_annotations
from activelabel.labels.tasks import Task
from activelabel.labels.tasks import Task as _Task
from activelabel.workspace.projects import ProjectStore
from activelabel.workspace.tasks_store import TaskStore


def build(tmp_path, spec, task="detection", videos=None, tasks=None, fps=None):
    """A project whose images are ``spec``: ``{image id: [class names]}`` (empty = background).

    ``videos`` maps image ids to a video id (frames are numbered in spec order; with ``fps`` they get
    a time too).
    """
    store = ProjectStore(tmp_path / "projects")
    project = store.create("P", "", task, ["a", "b", "c", "rare"])
    pdir = store.dir(project.id)
    videos = videos or {}
    records = []
    counters: dict[str, int] = {}
    for i in spec:
        video = videos.get(i, "")
        if video:
            counters[video] = counters.get(video, -1) + 1
        frame = counters.get(video) if video else None
        time = frame / fps if fps and frame is not None else None
        records.append(
            ImageRecord(i, f"{i}.png", f"images/{i}.png", 8, 8, 1, "t", video=video, frame=frame, time=time)
        )
    for chunk in tasks or [list(spec)]:  # tasks first: unplaced images would become an extra task
        TaskStore(pdir).create(images=chunk)
    Manifest(pdir).add(records)
    kind = Task(task)
    images = {
        i: [Label(c) if kind == Task.CLASSIFICATION else Label(c, bbox=[0, 0, 0.5, 0.5]) for c in cs]
        for i, cs in spec.items()
        if cs
    }
    save_annotations(pdir, AnnotationSet(kind, project.classes, images, {}))
    return pdir, project


def balanced(n=100):
    """Up to 100 images, one class each: a (50), b (30), c (10), rare (10)."""
    classes = ["a"] * 50 + ["b"] * 30 + ["c"] * 10 + ["rare"] * 10
    return {f"i{k:03d}": [c] for k, c in enumerate(classes[:n])}


def plan(pdir, project, **options):
    return plan_split(pdir, project, parse_options(options, [t.id for t in TaskStore(pdir).load()]))


def part_of(p):
    return {i: name for name, ids in p.parts.items() for i in ids}


def test_options_validation():
    ok = parse_options({"split": {"train": 60, "val": 20, "test": 20}, "seed": 7}, [1])
    assert ok.split == {"train": 60, "val": 20, "test": 20} and ok.seed == 7 and ok.kfold is None
    for bad in (
        {"split": {"train": 60, "val": 20, "test": 10}},
        {"split": {"train": 0, "val": 50, "test": 50}},
        {"split": {"train": 70.5, "val": 19.5, "test": 10}},
        {"split": {"train": True, "val": 20, "test": 10}},
        {"split": {"train": 70, "val": 20, "test": 10, "x": 0}},
        {"kfold": 1},
        {"kfold": 11},
        {"seed": "a"},
        {"tasks": [9]},
        {"background": "yes"},
    ):
        with pytest.raises(ValueError):
            parse_options(bad, [1])
    kf = parse_options({"kfold": 5, "split": {"train": 0, "val": 0, "test": 10}}, [1])
    assert kf.kfold == 5  # val ignored with K-fold: percentages need not add up


def test_deterministic_and_seed_changes_result(tmp_path):
    pdir, project = build(tmp_path, balanced())
    one, two = plan(pdir, project, seed=1), plan(pdir, project, seed=1)
    assert one.parts == two.parts and one.fingerprint() == two.fingerprint()
    other = plan(pdir, project, seed=2)
    assert other.parts != one.parts and other.fingerprint() != one.fingerprint()


def test_ratios_and_stratification_with_rare_class(tmp_path):
    pdir, project = build(tmp_path, balanced())
    p = plan(pdir, project)
    assert p.sizes() == {"train": 70, "val": 20, "test": 10}
    for name in ("train", "val", "test"):
        assert set(p.stats[name]["objects"]) == {"a", "b", "c", "rare"}, name
    assert p.stats["test"]["objects"]["rare"] == 1 and p.stats["train"]["objects"]["rare"] == 7
    assert not [w for w in p.warnings if w["code"] == "class_missing"]
    assert sorted(i for ids in p.parts.values() for i in ids) == sorted(balanced())


def test_video_frames_never_split(tmp_path):
    videos = {f"i{k:03d}": "v1" for k in range(0, 8)} | {f"i{k:03d}": "v2" for k in range(50, 58)}
    pdir, project = build(tmp_path, balanced(60), videos=videos)
    for seed in range(5):
        where = part_of(plan(pdir, project, seed=seed))
        assert len({where[f"i{k:03d}"] for k in range(0, 8)}) == 1
        assert len({where[f"i{k:03d}"] for k in range(50, 58)}) == 1


def test_near_duplicates_never_split_transitively(tmp_path):
    pdir, project = build(tmp_path, balanced(60))
    write_json(
        curation_path(pdir),
        {"duplicate_of": {"i001": "i000", "i002": "i001", "i010": "i009", "i020": "i099"}},
    )
    for seed in range(5):
        p = plan(pdir, project, seed=seed)
        where = part_of(p)
        assert len({where[i] for i in ("i000", "i001", "i002")}) == 1
        assert where["i009"] == where["i010"]
        assert p.duplicates_analysed
        assert not [w for w in p.warnings if w["code"] == "no_curation"]
    other_dir, other = build(tmp_path / "x", balanced(20))
    assert any(w["code"] == "no_curation" for w in plan(other_dir, other).warnings)


def test_background_off_and_on(tmp_path):
    spec = balanced(40) | {f"bg{k}": [] for k in range(20)}
    pdir, project = build(tmp_path, spec)
    off = plan(pdir, project)
    assert sum(off.sizes().values()) == 40 and all(s["background"] == 0 for s in off.stats.values())
    on = plan(pdir, project, background=True)
    assert sum(on.sizes().values()) == 60
    assert sum(s["background"] for s in on.stats.values()) == 20
    assert all(s["background"] > 0 for s in on.stats.values())
    assert all(abs(on.sizes()[k] - 60 * v / 100) <= 2 for k, v in on.options.split.items())
    assert not [i for i in on.labels if i.startswith("bg")]  # no label copy for background


def test_classification_has_no_background(tmp_path):
    spec = balanced(40) | {f"bg{k}": [] for k in range(10)}
    pdir, project = build(tmp_path, spec, task="classification")
    p = plan(pdir, project, background=True)
    assert sum(p.sizes().values()) == 40 and p.type == "classification"
    assert sum(p.stats["train"]["objects"].values()) == p.sizes()["train"]


def test_detection_objects_counted_and_multi_class(tmp_path):
    spec = {f"i{k:03d}": ["a", "a", "b"] if k % 2 else ["b"] for k in range(40)}
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project)
    assert sum(s["objects"]["a"] for s in p.stats.values()) == 40
    assert sum(s["objects"]["b"] for s in p.stats.values()) == 40


def test_tasks_filter_and_excluded_images(tmp_path):
    ids = list(balanced(40))
    pdir, project = build(tmp_path, balanced(40), tasks=[ids[:20], ids[20:]])
    Manifest(pdir).set_status(ids[:5], "excluded")
    assert sum(plan(pdir, project).sizes().values()) == 35
    second = plan(pdir, project, tasks=[2])
    assert set(ids[20:]) == {i for v in second.parts.values() for i in v}
    Manifest(pdir).set_status(ids[20:], "excluded")
    with pytest.raises(ValueError, match="no images"):
        plan(pdir, project, tasks=[2])


def test_a_project_with_every_image_excluded_says_so_instead_of_nothing_to_split(tmp_path):
    ids = list(balanced(10))
    pdir, project = build(tmp_path, balanced(10))
    Manifest(pdir).set_status(ids[:9], "excluded")
    assert sum(plan(pdir, project).sizes().values()) == 1  # one active image: it still splits
    Manifest(pdir).set_status(ids, "excluded")
    with pytest.raises(ValueError) as caught:
        plan(pdir, project)
    assert (caught.value.code, caught.value.params) == ("all_images_excluded", {"count": 10})


def test_zero_parts(tmp_path):
    pdir, project = build(tmp_path, balanced())
    p = plan(pdir, project, split={"train": 80, "val": 0, "test": 20})
    assert p.sizes() == {"train": 80, "val": 0, "test": 20}
    assert not [w for w in p.warnings if w.get("part") == "val"]


def test_kfold(tmp_path):
    pdir, project = build(tmp_path, balanced())
    p = plan(pdir, project, kfold=5, split={"train": 0, "val": 0, "test": 20})
    assert p.folds is not None and len(p.folds) == 5 and set(p.parts) == {"test"}
    assert p.sizes() == {"test": 20, "folds": [16] * 5}
    seen = [i for f in p.folds for i in f]
    assert len(seen) == len(set(seen)) == 80 and not set(seen) & set(p.parts["test"])
    assert set(seen) | set(p.parts["test"]) == set(balanced())
    for fold in p.stats["folds"]:
        assert set(fold["objects"]) == {"a", "b", "c", "rare"}
    assert p.preview()["sizes"]["folds"] == [16] * 5
    no_test = plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 0})
    assert no_test.parts == {"test": []} and sum(no_test.sizes()["folds"]) == 100
    small_dir, small = build(tmp_path / "y", {"i1": ["a"], "i2": ["a"]})
    with pytest.raises(ValueError, match="folds"):
        plan(small_dir, small, kfold=5)


def test_warnings(tmp_path):
    spec = {f"i{k:02d}": ["a"] for k in range(12)} | {"r1": ["rare"]}
    videos = {f"i{k:02d}": "v" for k in range(10)}
    pdir, project = build(tmp_path, spec, videos=videos)
    codes = {(w["code"], w.get("part")) for w in plan(pdir, project, videos="whole").warnings}
    assert ("few_images", "test") in codes
    assert ("class_missing", "val") in codes or ("class_missing", "test") in codes
    missing = [w for w in plan(pdir, project, videos="whole").warnings if w["code"] == "class_missing"]
    rare = [w for w in missing if w["class"] == "rare"]
    assert rare and all(w["available"] == 1 and w["avoidable"] is False for w in rare)  # 1 image, 3 parts
    assert all(w["avoidable"] for w in missing if w["class"] == "a")  # 12 images could fill 3 parts
    assert ("group_too_big", "val") in codes  # only where the big group moved the proportions
    assert any(c == "ratio_drift" for c, _ in codes)
    clean_dir, clean = build(tmp_path / "z", balanced())
    assert [w["code"] for w in plan(clean_dir, clean).warnings] == ["no_curation"]


def test_a_missing_class_with_enough_images_is_marked_avoidable(tmp_path):
    spec = {f"i{k:02d}": ["a"] for k in range(30)} | {f"r{k}": ["rare"] for k in range(3)}
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project, split={"train": 90, "val": 5, "test": 5}, seed=1)
    for w in p.warnings:
        if w["code"] == "class_missing":
            assert w["available"] == 3 and w["avoidable"] is True


def test_store_versions_immutable_numbering_and_incomplete(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    store = DatasetStore(pdir)
    assert store.versions() == []
    first = store.create(plan(pdir, project), " first ")
    second = store.create(plan(pdir, project, seed=3))
    assert (first["version"], second["version"], first["note"]) == (1, 2, "first")
    assert [v["version"] for v in store.versions()] == [2, 1]
    stored = json.loads((pdir / "datasets" / "v1.json").read_text(encoding="utf-8"))
    assert stored["fingerprint"] and stored["options"]["seed"] == 42 and stored["type"] == "detection"
    # immutability: editing the annotations later leaves the stored copy alone
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]
    save_annotations(pdir, annotations)
    assert store.read(1)["labels"]["i000"][0]["label"] == "a"
    assert "labels" not in store.get(1) and sum(store.get(1)["sizes"].values()) == 30
    # numbers are never reused, even after deleting the newest
    store.delete(2)
    assert store.create(plan(pdir, project))["version"] == 3
    store.delete(1)
    assert [v["version"] for v in store.versions()] == [3]
    with pytest.raises(KeyError):
        store.get(1)
    with pytest.raises(KeyError):
        store.delete(1)
    # incomplete: an image of the version leaves the project
    assert store.get(3)["incomplete"] is False
    Manifest(pdir).delete(["i000"])
    assert store.get(3)["incomplete"] is True and store.versions()[0]["incomplete"] is True


def test_stale_counts_labels_changed_after_the_version(tmp_path):
    pdir, project = build(tmp_path, {**balanced(30), "bg": []}, tasks=None)
    store = DatasetStore(pdir)
    store.create(plan(pdir, project, background=True))
    fresh = {"changed_images": 0, "added": 0, "removed": 0, "excluded": 0, "restored": 0}
    assert store.get(1)["stale"] == fresh and store.versions()[0]["stale"] == fresh
    annotations = load_annotations(pdir)
    annotations.images["i000"] = [Label("rare", bbox=[0, 0, 1, 1])]  # changed
    annotations.images["i001"].append(Label("a", bbox=[0, 0, 0.5, 0.5], score=0.9))  # a prediction: ignored
    annotations.images["bg"] = [Label("b", bbox=[0, 0, 1, 1])]  # added
    del annotations.images["i002"]  # removed
    save_annotations(pdir, annotations)
    expected = {"changed_images": 1, "added": 1, "removed": 1, "excluded": 0, "restored": 0}
    assert store.versions()[0]["stale"] == expected and store.get(1)["stale"] == expected
    assert store.create(plan(pdir, project, background=True))["stale"] == fresh
    assert store.get(2)["stale"] == fresh and store.get(1)["stale"] == expected


def test_excluding_or_restoring_images_makes_a_version_stale(tmp_path):
    """Images left out or put back after a version count; a deleted image only makes it incomplete (#636)."""
    pdir, project = build(tmp_path, balanced(30), tasks=None)
    manifest = Manifest(pdir)
    manifest.set_status(["i029"], "excluded")
    store = DatasetStore(pdir)
    store.create(plan(pdir, project))
    assert store.get(1)["stale"] == {
        "changed_images": 0,
        "added": 0,
        "removed": 0,
        "excluded": 0,
        "restored": 0,
    }
    manifest.set_status(["i000", "i001"], "excluded")
    manifest.set_status(["i029"], "active")
    manifest.delete(["i002"])
    stale = store.versions()[0]["stale"]
    assert (stale["excluded"], stale["restored"], stale["removed"]) == (2, 1, 0)
    assert store.get(1)["incomplete"] is True
    manifest.set_status(["i000", "i001"], "active")
    assert store.get(1)["stale"]["excluded"] == 0


def test_image_ids_parts_and_folds(tmp_path):
    pdir, project = build(tmp_path, balanced())
    store = DatasetStore(pdir)
    plain = store.create(plan(pdir, project))["version"]
    assert len(store.image_ids(plain, "val")) == 20 and len(store.image_ids(plain)) == 100
    with pytest.raises(ValueError):
        store.image_ids(plain, fold=0)
    with pytest.raises(ValueError):
        store.image_ids(plain, "other")
    kf = store.create(plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 20}))["version"]
    assert len(store.image_ids(kf, "test")) == 20
    val, train = store.image_ids(kf, "val", 1), store.image_ids(kf, "train", 1)
    assert len(val) == 20 and len(train) == 60 and not set(val) & set(train)
    assert store.image_ids(kf, fold=1) == val
    with pytest.raises(ValueError):
        store.image_ids(kf, "train")
    with pytest.raises(ValueError):
        store.image_ids(kf, "val", 4)


def video_case(tmp_path, frames=50, fps=2, **extra):
    """One video of ``frames`` frames plus two single images: the case that used to give 98/2/0."""
    spec = {f"f{k:02d}": ["a"] for k in range(frames)} | {"x1": ["a"], "x2": ["b"]}
    videos = {f"f{k:02d}": "v1" for k in range(frames)}
    return build(tmp_path, spec, videos=videos, fps=fps, **extra)


def segments_of(p, part):
    (video,) = p.videos
    return [s for s in video["segments"] if s["part"] == part]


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
    pdir, project = video_case(tmp_path)  # 2 fps: a gap of 1 s = 2 frames
    p = plan(pdir, project, gap_seconds=1.0)
    (video,) = p.videos
    where = part_of(p)
    frames = {k: f"f{k:02d}" for k in range(50)}
    protected = [n for n, i in frames.items() if where.get(i) in ("val", "test")]
    expected = {
        n
        for n, i in frames.items()
        if i not in where or where[i] == "train"
        if any(abs(n - m) <= 2 for m in protected)
    }
    left_out = {n for n, i in frames.items() if i not in where}
    assert left_out and left_out <= expected
    assert len(left_out) == video["gap"] == p.stats["gap"]
    assert not [i for i in p.labels if i not in where]
    assert sum(p.sizes().values()) == 52 - video["gap"]
    for n, i in frames.items():  # no train frame left within the gap of a val/test frame
        if where.get(i) == "train":
            assert all(abs(n - m) > 2 for m in protected)
    none = plan(pdir, project, gap_seconds=0)
    assert none.videos[0]["gap"] == 0 and sum(none.sizes().values()) == 52
    assert (
        none.stats["gap"] == 0 and sum(len(v) for v in none.parts.values()) == 52
    )  # 0 = off: no frame dropped


def test_gap_seconds_is_zero_when_frames_have_no_time(tmp_path):
    pdir, project = video_case(tmp_path, fps=None)  # frames without time: no gap can be measured
    p = plan(pdir, project, gap_seconds=1.0)
    (video,) = p.videos
    assert video["split"] and video["gap"] == 0 and video["gap_seconds"] == 0.0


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


def test_split_is_deterministic(tmp_path):
    pdir, project = video_case(tmp_path)
    one, two = plan(pdir, project, seed=3), plan(pdir, project, seed=3)
    assert one.parts == two.parts and one.videos == two.videos and one.fingerprint() == two.fingerprint()
    assert one.options.as_dict()["videos"] == "auto" and one.options.as_dict()["gap_seconds"] == 0.5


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
            assert after["first_frame"] - before["last_frame"] > 1  # a neighbour belongs to another part
    info = next(w for w in p.warnings if w["code"] == "video_split")
    assert info["parts"] == ["test", "fold"]
    # only one video and five folds: whole cannot even be built, auto cuts the video
    pdir2, project2 = video_case(tmp_path / "k", frames=40)
    options = {"kfold": 5, "split": {"train": 0, "val": 0, "test": 0}}
    assert plan(pdir2, project2, **options).folds is not None
    with pytest.raises(ValueError, match="folds"):
        plan(pdir2, project2, videos="whole", **options)


def test_video_options_validation():
    for bad in (
        {"videos": "x"},
        {"gap_seconds": -1},
        {"gap_seconds": "1"},
        {"gap_seconds": True},
        {"gap_seconds": 1e9},
    ):
        with pytest.raises(ValueError):
            parse_options(bad, [1])
    ok = parse_options({"videos": "whole", "gap_seconds": 0}, [1])
    assert (ok.videos, ok.gap_seconds) == ("whole", 0.0)
    assert parse_options({}, [1]).videos == "auto" and parse_options({}, [1]).gap_seconds == 0.5


def test_summary_keeps_the_video_report(tmp_path):
    pdir, project = video_case(tmp_path)
    store = DatasetStore(pdir)
    made = store.create(plan(pdir, project))
    assert made["videos"][0]["split"] and store.versions()[0]["videos"] == made["videos"]
    assert any(w["code"] == "video_split" for w in made["warnings"])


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


def test_group_warning_names_its_real_cause(tmp_path):
    pdir, project = build(tmp_path / "one", {"a1": ["a"], "a2": ["b"]})
    assert not [w for w in plan(pdir, project).warnings if w["code"] == "group_too_big"]  # no group at all
    spec = {f"i{k:02d}": ["a"] for k in range(20)}
    pdir, project = build(tmp_path / "dups", spec)
    write_json(curation_path(pdir), {"duplicate_of": {f"i{k:02d}": "i00" for k in range(1, 17)}})
    found = [w for w in plan(pdir, project).warnings if w["code"] == "group_too_big"]
    assert found and {w["cause"] for w in found} == {"duplicates"}  # not a video: no video in this project
    videos = {f"i{k:02d}": "v1" for k in range(17)}
    pdir, project = build(tmp_path / "vid", spec, videos=videos)
    found = [w for w in plan(pdir, project, videos="whole").warnings if w["code"] == "group_too_big"]
    assert found and {w["cause"] for w in found} == {"video"}


def build_with(tmp_path, task, labels_by_image):
    """A project of ``task`` whose images carry exactly these ``Label`` lists."""

    pdir, project = build(tmp_path, {i: ["a"] for i in labels_by_image}, task=task)
    images = {i: v for i, v in labels_by_image.items() if v}
    save_annotations(pdir, AnnotationSet(_Task(task), project.classes, images, {}))
    return pdir, project


def codes(p):
    return {w["code"]: w for w in p.warnings}


def test_labels_without_the_task_shape_do_not_count(tmp_path):
    good = {f"g{k:02d}": [Label("a", bbox=[0.1, 0.1, 0.4, 0.4])] for k in range(14)}
    bad = {f"n{k}": [Label("b")] for k in range(3)}  # a class without a box: not a detection label
    pdir, project = build_with(tmp_path, "detection", good | bad)
    p = plan(pdir, project)
    used = {i for ids in p.parts.values() for i in ids}
    assert used == set(good)
    warning = codes(p)["labels_without_geometry"]
    assert warning["count"] == 3 and set(warning["examples"]) <= set(bad)
    assert all("b" not in v["objects"] for v in p.stats.values())  # not in the proportions either


def test_nothing_usable_is_refused_with_a_code(tmp_path):
    pdir, project = build_with(
        tmp_path, "segmentation", {f"i{k}": [Label("a", bbox=[0, 0, 0.5, 0.5])] for k in range(6)}
    )
    with pytest.raises(ValueError) as caught:
        plan(pdir, project)
    assert caught.value.code == "no_usable_labels"
    pdir, project = build_with(tmp_path / "two", "detection", {"x": []})
    with pytest.raises(ValueError) as caught:
        plan(pdir, project)
    assert caught.value.code == "nothing_to_split"


def test_classification_keeps_the_first_class_and_says_so(tmp_path):
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b")] for k in range(14)}
    spec["i00"] = [Label("a"), Label("b")]
    pdir, project = build_with(tmp_path, "classification", spec)
    p = plan(pdir, project)
    assert codes(p)["multiple_classes"]["count"] == 1 and codes(p)["multiple_classes"]["examples"] == ["i00"]
    assert [lb["label"] for lb in p.labels["i00"]] == ["a"]


def test_poses_must_have_the_same_number_of_points(tmp_path):
    def pose(n):
        return [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(n)])]

    spec = {f"p{k:02d}": pose(3) for k in range(12)} | {"odd1": pose(2), "odd2": pose(5)}
    pdir, project = build_with(tmp_path, "keypoints", spec)
    p = plan(pdir, project)
    warning = codes(p)["keypoints_count_mismatch"]
    assert warning["count"] == 2 and warning["expected"] == 3 and set(warning["examples"]) == {"odd1", "odd2"}
    assert not {"odd1", "odd2"} & {i for ids in p.parts.values() for i in ids}


def test_split_errors_carry_a_code():
    def code(options, tasks=(1,)):
        with pytest.raises(CodedError) as caught:
            parse_options(options, list(tasks))
        return caught.value.code

    assert code({"split": {"train": 60, "val": 20, "test": 10}}) == "split_sum"
    assert code({"split": {"train": 0, "val": 50, "test": 50}}) == "split_train_empty"
    assert code({"split": {"train": 70.5, "val": 19.5, "test": 10}}) == "not_whole_number"
    assert code({"split": {"train": 70, "val": 20, "test": 10, "x": 0}}) == "split_unknown_part"
    assert code({"kfold": 11}) == "kfold_range"
    assert code({"tasks": [9]}) == "task_not_found"
    assert code({"gap_seconds": -1}) == "gap_range" and code({"videos": "x"}) == "videos_mode"


def test_kfold_with_too_few_groups_says_how_many(tmp_path):
    pdir, project = build(tmp_path, {"a": ["a"], "b": ["b"]})
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, kfold=3)
    assert caught.value.code == "kfold_too_few_groups" and caught.value.params == {"groups": 2, "folds": 3}


# ---------------------------------------------------------------------------
# Statistical properties of the split over many random datasets (seeded, so reproducible)

SHARES = {"train": 0.7, "val": 0.2, "test": 0.1}
KINDS = ("imbalanced", "longtail", "multilabel", "videos")


def zipf_counts(rng: random.Random, classes: int, images: int) -> list[int]:
    """Images per class following a Zipf-like law (at least 1 each).

    Args:
        rng: random generator.
        classes: number of classes.
        images: about how many images in total.

    Returns:
        The count of each class, most frequent first.
    """
    weights = [1 / (rank + 1) ** rng.uniform(0.8, 2.0) for rank in range(classes)]
    return [max(1, round(images * w / sum(weights))) for w in weights]


def synthetic(
    kind: str, rng: random.Random
) -> tuple[list[str], dict[str, set[str]], dict[str, str], dict[str, str]]:
    """A random dataset of one of ``KINDS``.

    ``imbalanced``/``longtail``: one class per image with Zipf counts (long tail: three classes of 1-6
    images); ``multilabel``: 1-4 classes per image; ``videos``: 10-60 videos of 1-40 frames (a main class,
    sometimes a second one) plus single images linked in near-duplicate pairs.

    Args:
        kind: one of ``KINDS``.
        rng: random generator.

    Returns:
        Image ids, classes of each image, video of each frame, near-duplicate links (``dup -> kept``).
    """
    names = [f"c{j}" for j in range(rng.randint(3, 25))]
    images: list[str] = []
    classes_of: dict[str, set[str]] = {}
    videos: dict[str, str] = {}
    duplicate_of: dict[str, str] = {}
    if kind in ("imbalanced", "longtail"):
        counts = zipf_counts(rng, len(names), rng.randint(80, 600))
        if kind == "longtail":
            counts[-3:] = [rng.randint(1, 6) for _ in range(3)]
        for name, count in zip(names, counts, strict=True):
            for _ in range(count):
                images.append(f"i{len(images)}")
                classes_of[images[-1]] = {name}
    elif kind == "multilabel":
        weights = [1 / (rank + 1) ** 1.2 for rank in range(len(names))]
        for _ in range(rng.randint(100, 600)):
            images.append(f"i{len(images)}")
            classes_of[images[-1]] = set(
                rng.choices(names, weights=weights, k=rng.choice([1, 1, 2, 2, 3, 4]))
            )
    else:
        for v in range(rng.randint(10, 60)):
            main = rng.choices(names, weights=[1 / (rank + 1) for rank in range(len(names))])[0]
            for f in range(rng.randint(1, 40)):
                images.append(f"v{v}f{f}")
                videos[images[-1]] = f"v{v}"
                classes_of[images[-1]] = {main} | ({rng.choice(names)} if rng.random() < 0.3 else set())
        singles = [f"s{k}" for k in range(rng.randint(20, 100))]
        for image_id in singles:
            images.append(image_id)
            classes_of[image_id] = {rng.choice(names)}
        for _ in range(len(singles) // 10):
            dup, kept = rng.sample(singles, 2)
            duplicate_of[dup] = kept
    return images, classes_of, videos, duplicate_of


def class_counts(groups: list[Group]) -> Counter[str]:
    """Images per class over some groups.

    Args:
        groups: the groups.

    Returns:
        Class -> images that have it.
    """
    total: Counter[str] = Counter()
    for g in groups:
        total.update(g.classes)
    return total


def kl_divergence(part: Counter[str], whole: Counter[str]) -> float:
    """KL divergence (nats) of the class distribution of a part from the global one.

    Args:
        part: class counts of the part.
        whole: class counts of every image.

    Returns:
        ``sum p log(p / q)`` over the classes of the part (0 for identical distributions).
    """
    n_part, n_whole = sum(part.values()), sum(whole.values())
    return sum((k / n_part) * math.log((k / n_part) / (whole[c] / n_whole)) for c, k in part.items() if k)


def random_assign(groups: list[Group], seed: int) -> dict[str, list[Group]]:
    """Baseline: every group to a part drawn with the requested probabilities.

    Args:
        groups: the groups.
        seed: seed of the draw.

    Returns:
        Part -> its groups.
    """
    rng = random.Random(seed)
    out: dict[str, list[Group]] = {p: [] for p in SHARES}
    for g in groups:
        out[rng.choices(list(SHARES), weights=list(SHARES.values()))[0]].append(g)
    return out


@pytest.mark.parametrize("kind", KINDS)
def test_split_is_deterministic_and_never_breaks_a_group(kind):
    for seed in range(25):
        images, classes_of, videos, duplicate_of = synthetic(kind, random.Random(seed))
        groups = build_groups(images, videos, duplicate_of, classes_of)
        out = assign(groups, SHARES, random.Random(seed))
        again = assign(build_groups(images, videos, duplicate_of, classes_of), SHARES, random.Random(seed))
        assert {p: [g.images for g in gs] for p, gs in out.items()} == {
            p: [g.images for g in gs] for p, gs in again.items()
        }
        where = {i: p for p, gs in out.items() for g in gs for i in g.images}
        placed = [i for gs in out.values() for g in gs for i in g.images]
        assert len(placed) == len(set(placed)) == len(images)  # disjoint and covering
        for video in set(videos.values()):  # a whole video in one part: no leakage between its frames
            assert len({where[i] for i in images if videos.get(i) == video}) == 1
        for dup, kept in duplicate_of.items():  # near duplicates together
            assert where[dup] == where[kept]


@pytest.mark.parametrize("kind", ("imbalanced", "longtail"))
def test_single_label_classes_follow_the_requested_shares(kind):
    """Classes with n * share >= 1 in every part get each share within one image; rarer may deviate (#347)."""
    for seed in range(25):
        images, classes_of, videos, duplicate_of = synthetic(kind, random.Random(seed))
        groups = build_groups(images, videos, duplicate_of, classes_of)
        out = assign(groups, SHARES, random.Random(seed))
        totals = class_counts(groups)
        got = {p: class_counts(gs) for p, gs in out.items()}
        for c, n in totals.items():
            if n * min(SHARES.values()) >= 1:
                for p, share in SHARES.items():
                    assert abs(got[p][c] - n * share) <= 1.0, (seed, c, p)


@pytest.mark.parametrize("kind", KINDS)
def test_split_beats_a_random_split(kind):
    """Worst-part KL divergence well below a random split's (half; 0.8 with whole videos); shares close."""
    ours, baseline = [], []
    for seed in range(25):
        images, classes_of, videos, duplicate_of = synthetic(kind, random.Random(seed))
        groups = build_groups(images, videos, duplicate_of, classes_of)
        totals = class_counts(groups)
        out = assign(groups, SHARES, random.Random(seed))
        ours.append(max(kl_divergence(class_counts(gs), totals) for gs in out.values()))
        baseline.append(
            max(kl_divergence(class_counts(gs), totals) for gs in random_assign(groups, seed).values())
        )
        sizes = {p: sum(len(g.images) for g in gs) / len(images) for p, gs in out.items()}
        if kind != "videos":  # whole videos of up to 40 frames move the shares more
            # rare classes placed in every part first (#347) cost a few points on small sets
            assert max(abs(sizes[p] - s) for p, s in SHARES.items()) < 0.08
    assert sum(ours) <= (0.8 if kind == "videos" else 0.5) * sum(baseline)  # whole videos limit the balance


@pytest.mark.parametrize("k", (3, 5, 10))
def test_kfold_folds_hold_every_class_with_enough_groups(k):
    shares = {str(n): 1 / k for n in range(k)}
    for kind in ("imbalanced", "multilabel"):
        for seed in range(15):
            images, classes_of, videos, duplicate_of = synthetic(kind, random.Random(seed))
            groups = build_groups(images, videos, duplicate_of, classes_of)
            folds = assign(groups, shares, random.Random(seed))
            placed = [i for gs in folds.values() for g in gs for i in g.images]
            assert len(placed) == len(set(placed)) == len(images)  # disjoint and covering
            if kind == "imbalanced":
                for c, n in Counter(c for g in groups for c in g.classes).items():
                    if n >= k:
                        assert all(class_counts(gs)[c] for gs in folds.values()), (seed, c)


def test_rare_class_shares():
    """A class of n single images with 70/20/10: one in every part first (#347), then the requested shares."""
    common = [Group([f"c{k}"], Counter({"common": 1})) for k in range(200)]
    expected = {
        1: (1, 0, 0),
        2: (1, 1, 0),
        3: (1, 1, 1),
        5: (3, 1, 1),
        6: (4, 1, 1),
        10: (7, 2, 1),
        20: (14, 4, 2),
    }
    for n, shares in expected.items():
        rare = [Group([f"r{k}"], Counter({"rare": 1})) for k in range(n)]
        out = assign(rare + common, SHARES, random.Random(0))
        assert tuple(class_counts(out[p])["rare"] for p in SHARES) == shares, n


def test_rare_class_reaches_every_part_when_it_has_enough_groups():
    common = [Group([f"c{k}"], Counter({"common": 1})) for k in range(200)]
    for n in (3, 4, 5):
        rare = [Group([f"r{k}"], Counter({"rare": 1})) for k in range(n)]
        for seed in range(20):
            out = assign(rare + common, SHARES, random.Random(seed))
            assert all(class_counts(out[p])["rare"] for p in SHARES), (n, seed)


@pytest.mark.parametrize("kind", ("imbalanced", "longtail", "multilabel"))
def test_classes_in_enough_groups_reach_every_part(kind):
    """A class in at least as many groups as parts is in every part (#347).

    Always for one class per image; with several classes per image a class that is never the rarest of
    its images follows the others, so a few may still miss a part (at most 1%).
    """
    eligible = missed = 0
    for seed in range(25):
        images, classes_of, videos, duplicate_of = synthetic(kind, random.Random(seed))
        groups = build_groups(images, videos, duplicate_of, classes_of)
        out = assign(groups, SHARES, random.Random(seed))
        for c, n in Counter(c for g in groups for c in g.classes).items():
            if n >= len(SHARES):
                eligible += 1
                missed += not all(class_counts(gs)[c] for gs in out.values())
    assert missed <= (0.01 * eligible if kind == "multilabel" else 0), (missed, eligible)


def test_rare_class_missing_from_a_part_is_warned(tmp_path):
    spec = {f"i{k:03d}": ["a"] for k in range(60)} | {f"r{k}": ["rare"] for k in range(2)}
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project)
    missing = {(w["part"], w["class"]) for w in p.warnings if w["code"] == "class_missing"}
    absent = {part for part in ("train", "val", "test") if "rare" not in p.stats[part]["objects"]}
    assert absent and missing == {(part, "rare") for part in absent}


# ---------------------------------------------------------------------------
# Adaptive video split (#349): whole videos when there are enough, spaced segments otherwise

FPS = 5
HOLDOUT = ("train", "val", "test")


def timeline_videos(rng: random.Random, count: int) -> tuple[dict[str, list[str]], dict[str, str]]:
    """Videos whose classes change over time: ``a``, then ``b``, then ``rare`` at the end (some ``c``).

    Args:
        rng: random generator.
        count: number of videos.

    Returns:
        ``spec`` (image id -> classes) and ``videos`` (image id -> video id) for :func:`build`.
    """
    spec: dict[str, list[str]] = {}
    videos: dict[str, str] = {}
    for v in range(count):
        frames = rng.randint(100, 250)
        first = rng.randint(20, frames - 60)
        second = rng.randint(first + 20, frames - 20)
        for f in range(frames):
            image_id = f"v{v}f{f:03d}"
            spec[image_id] = [
                "c" if rng.random() < 0.2 else ("a" if f < first else "b" if f < second else "rare")
            ]
            videos[image_id] = f"v{v}"
    return spec, videos


def seconds_of(image_id: str) -> float:
    """Time of a frame named ``v<video>f<frame>`` (its number over ``FPS``).

    Args:
        image_id: the frame's id.

    Returns:
        The time in seconds.
    """
    return int(image_id.split("f")[1]) / FPS


def gap_violations(p, videos: dict[str, str]) -> int:
    """Pairs of frames of one cut video, in different parts, closer than that video's gap.

    Args:
        p: the plan.
        videos: image id -> video id.

    Returns:
        How many such pairs there are (0 when the safety gap holds).
    """
    where = part_of(p)
    gaps = {v["video"]: v["gap_seconds"] for v in p.videos if v["split"]}
    frames: dict[str, list[str]] = {}
    for i in where:
        if videos.get(i) in gaps:
            frames.setdefault(videos[i], []).append(i)
    return sum(
        1
        for video, ids in frames.items()
        for i in ids
        for j in ids
        if where[i] != where[j] and abs(seconds_of(i) - seconds_of(j)) <= gaps[video] + 1e-9
    )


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
    spec = {f"v0f{f:03d}": ["a"] for f in range(100)} | {"x1": ["a"], "x2": ["b"]}
    videos = {i: "v0" for i in spec if i.startswith("v0")}
    pdir, project = build(tmp_path, spec, videos=videos, fps=1)  # one frame per second
    (video,) = plan(pdir, project).videos
    assert video["split"] and video["gap_seconds"] == 1.0  # at least the next frame
    write_json(curation_path(pdir), {"duplicate_of": {"v0f010": "v0f014", "v0f050": "v0f053"}})
    assert plan(pdir, project).videos[0]["gap_seconds"] == 4.0  # the longest near-duplicate span
    write_json(curation_path(pdir), {"duplicate_of": {"v0f000": "v0f090"}})
    assert plan(pdir, project).videos[0]["gap_seconds"] == pytest.approx(9.9)  # at most a tenth of 99 s
    assert plan(pdir, project, gap_seconds=0).stats["gap"] == 0


def test_a_split_that_leaves_parts_out_names_them():
    with pytest.raises(CodedError) as info:
        parse_options({"split": {"train": 100}}, [1])
    assert info.value.code == "split_incomplete" and info.value.params["parts"] == ["val", "test"]
    assert parse_options({"split": {"train": 70, "val": 20}}, [1]).split["test"] == 10  # still adds up to 100
    assert (
        parse_options({"kfold": 3, "split": {"test": 10}}, [1]).kfold == 3
    )  # K-fold needs only the test part


def test_the_seed_stays_in_a_range_every_generator_takes():
    assert parse_options({"seed": 0}, [1]).seed == 0
    assert parse_options({"seed": MAX_SEED}, [1]).seed == MAX_SEED
    for bad in (-1, MAX_SEED + 1, 10**30):
        with pytest.raises(CodedError) as info:
            parse_options({"seed": bad}, [1])
        assert info.value.code == "seed_range" and info.value.params["max"] == MAX_SEED


def test_a_class_of_the_project_without_any_label_is_warned(tmp_path):
    """The project declares a, b, c and rare; a split that has none of "c" and "rare" says so (#636)."""
    pdir, project = build(tmp_path, {f"i{n:03d}": ["a" if n % 2 else "b"] for n in range(30)})
    found = [w for w in plan(pdir, project).warnings if w["code"] == "classes_unused"]
    assert found == [{"code": "classes_unused", "classes": ["c", "rare"]}]


def test_kfold_test_share_has_the_same_limit_as_the_interface():
    """#636 item 9: the server refuses what the dialog refuses (test above 90 % with K-fold)."""
    assert parse_options({"kfold": 5, "split": {"test": 90}}, []).split["test"] == 90
    with pytest.raises(CodedError) as info:
        parse_options({"kfold": 5, "split": {"test": 95}}, [])
    assert info.value.code == "kfold_test_too_big" and info.value.params == {"max": 90}


# -- regression: stratified by bins of the values of the first target (#619) ---------------------------
def build_values(tmp_path, values, targets=("age", "height")):
    """A regression project whose images ``i000``... have ``values``: ``{image id: {target: value}}``."""
    store = ProjectStore(tmp_path / "projects")
    project = store.create("R", "", "regression", list(targets))
    pdir = store.dir(project.id)
    TaskStore(pdir).create(images=list(values))
    Manifest(pdir).add([ImageRecord(i, f"{i}.png", f"images/{i}.png", 8, 8, 1, "t") for i in values])
    images = {i: [Label(t, value=v) for t, v in found.items()] for i, found in values.items() if found}
    save_annotations(pdir, AnnotationSet(_Task.REGRESSION, list(targets), images, {}))
    return pdir, project


def test_value_bins_are_quantiles_and_equal_values_share_one():
    values = {f"i{k}": float(k) for k in range(50)}
    bins = value_bins(values)
    assert Counter(bins.values()) == {0: 10, 1: 10, 2: 10, 3: 10, 4: 10}
    assert bins["i0"] == 0 and bins["i49"] == 4
    assert Counter(value_bins({f"i{k}": float(k) for k in range(20)}).values()) == {0: 10, 1: 10}
    assert set(value_bins({f"i{k}": 1.0 for k in range(30)}).values()) == {0}  # equal values: one bin
    three = {f"i{k}": float(k % 3) for k in range(60)}
    assert sorted(set(value_bins(three).values())) == [0, 1, 2]  # three distinct values: three bins
    assert set(value_bins({"a": 1.0, "b": 2.0}).values()) == {0}  # too few values for two bins


def test_regression_strata_use_the_first_target_with_values_and_warn_on_a_constant_one():
    labels = {f"i{k:02d}": [Label("height", value=1.75), Label("age", value=float(k))] for k in range(50)}
    labels["none"] = [Label("height", value=1.75)]  # no age: no stratum
    strata, warnings = regression_strata(labels, ["weight", "age", "height"])
    assert strata["i00"] == {"age #0"} and strata["i49"] == {"age #4"} and strata["none"] == set()
    assert warnings == [{"code": "target_constant", "target": "height", "value": 1.75}]


def test_a_regression_split_spreads_low_and_high_values_over_the_parts(tmp_path):
    pdir, project = build_values(tmp_path, {f"i{k:03d}": {"age": float(k)} for k in range(100)})
    p = plan(pdir, project, split={"train": 60, "val": 20, "test": 20})
    for part in ("val", "test"):
        ages = sorted(int(i[1:]) for i in p.parts[part])
        assert len(ages) == 20 and {a // 20 for a in ages} == {0, 1, 2, 3, 4}, part  # every bin in the part
    assert p.type == "regression" and p.classes == ["age", "height"]
    assert {w["code"] for w in p.warnings} >= {"classes_unused"}  # height has no value
    assert p.labels["i000"] == [{"label": "age", "value": 0.0}]


def test_a_regression_split_leaves_out_images_without_values_and_keeps_one_value_per_target(tmp_path):
    values = {f"i{k:03d}": {"age": float(k)} for k in range(20)}
    values["empty"] = {}
    pdir, project = build_values(tmp_path, values)
    found = load_annotations(pdir)
    found.images["i000"].append(Label("age", value=99.0))  # a second value of the same target
    save_annotations(pdir, found)
    p = plan(pdir, project, kfold=4)
    used = {i for f in p.folds for i in f} | set(p.parts["test"])
    assert "empty" not in used and len(used) == 20
    assert p.labels["i000"] == [{"label": "age", "value": 0.0}]


# ---------------------------------------------------------------- grouping and leaks (#609)


def save_map(pdir, groups):
    """A similarity map whose ``groups`` is ``{image id: group number}``."""
    SimilarityStore(pdir).update(
        points={"ids": list(groups), "xy": [[0, 0]] * len(groups), "group": list(groups.values())}
    )


def tasks_of(n_tasks, n=100):
    ids = list(balanced(n))
    return [ids[k::n_tasks] for k in range(n_tasks)]


def assert_whole(groups, where):
    for members in groups:
        assert len({where[i] for i in members}) == 1, members


def test_grouping_options_validation():
    ok = parse_options({"group_by": "task", "balance_map": False}, [1])
    assert (ok.group_by, ok.balance_map) == ("task", False)
    assert ok.as_dict()["group_by"] == "task" and ok.as_dict()["balance_map"] is False
    assert parse_options({}, [1]).group_by == "none"
    for bad, code in (
        ({"group_by": "folder"}, "group_by_mode"),
        ({"balance_map": "yes"}, "balance_map_not_bool"),
        ({"group_by": "cluster", "balance_map": True}, "balance_map_with_cluster"),
    ):
        with pytest.raises(CodedError) as caught:
            parse_options(bad, [1])
        assert caught.value.code == code


@pytest.mark.parametrize("seed", [0, 1, 2])
def test_group_by_task_keeps_each_task_in_one_part_and_balances_the_classes(tmp_path, seed):
    chunks = tasks_of(20)
    pdir, project = build(tmp_path, balanced(), tasks=chunks)
    p = plan(pdir, project, group_by="task", seed=seed)
    assert_whole(chunks, part_of(p))
    for name in ("train", "val", "test"):
        assert set(p.stats[name]["objects"]) == {"a", "b", "c", "rare"}, name
    assert p.sizes() == {"train": 70, "val": 20, "test": 10}  # 20 equal tasks reach the shares exactly
    assert p.options.as_dict()["group_by"] == "task"


def test_group_by_task_with_kfold_keeps_each_task_in_one_fold(tmp_path):
    chunks = tasks_of(12)
    pdir, project = build(tmp_path, balanced(), tasks=chunks)
    p = plan(pdir, project, group_by="task", kfold=4, split={"train": 0, "val": 0, "test": 25})
    where = part_of(p) | {i: f"fold{n}" for n, f in enumerate(p.folds) for i in f}
    assert_whole(chunks, where)
    assert all(p.folds) and p.parts["test"]


def test_group_by_task_with_too_few_tasks_is_refused_with_a_code(tmp_path):
    pdir, project = build(tmp_path, balanced(), tasks=tasks_of(2))
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, group_by="task")
    assert caught.value.code == "split_too_few_groups" and caught.value.params == {"groups": 2, "parts": 3}
    plan(pdir, project, group_by="task", split={"train": 50, "val": 50, "test": 0})  # two parts: fine
    with pytest.raises(CodedError) as folds:
        plan(pdir, project, group_by="task", kfold=3, split={"train": 0, "val": 0, "test": 0})
    assert folds.value.code == "kfold_too_few_groups"


def test_group_by_task_keeps_a_big_video_whole(tmp_path):
    videos = {f"i{k:03d}": "v1" for k in range(0, 80)}
    rest = [[i for i in chunk if i not in videos] for chunk in tasks_of(5)]
    pdir, project = build(tmp_path, balanced(), videos=videos, tasks=[list(videos), *rest])
    p = plan(pdir, project, group_by="task")
    assert len({part_of(p)[i] for i in videos}) == 1
    assert not any(v["split"] for v in p.videos)
    auto = plan(pdir, project)
    assert any(v["split"] for v in auto.videos)  # without grouping the same video is cut


def test_group_by_cluster_keeps_each_map_group_in_one_part(tmp_path):
    pdir, project = build(tmp_path, balanced())
    groups = {i: n % 10 for n, i in enumerate(balanced())}
    save_map(pdir, groups)
    p = plan(pdir, project, group_by="cluster")
    assert_whole([[i for i, g in groups.items() if g == k] for k in range(10)], part_of(p))
    assert p.map_groups == 10 and p.preview()["map_groups"] == 10
    big = [w for w in p.warnings if w["code"] == "group_too_big"]
    assert all(w["cause"] == "cluster" for w in big)


def test_cluster_bonds_take_the_majority_group_of_a_video_and_skip_images_off_the_map():
    video_of = {"f1": "v", "f2": "v", "f3": "v", "x": "", "y": ""}
    groups = {"f1": 2, "f2": 2, "f3": 5, "x": 5}
    bonds = group_bonds("cluster", [], ["f1", "f2", "f3", "x", "y"], video_of, groups)
    assert bonds == [("f1", "cluster:2"), ("f2", "cluster:2"), ("f3", "cluster:2"), ("x", "cluster:5")]
    task = type("T", (), {"id": 4, "images": ["x", "zz"]})()
    assert group_bonds("task", [task], ["x", "y"], video_of, groups) == [("x", "task:4")]
    assert group_bonds("none", [task], ["x"], video_of, groups) == []


def test_map_groups_leave_out_noise_and_are_empty_without_a_map(tmp_path):
    assert map_groups(tmp_path) == {}
    save_map(tmp_path, {"a": 0, "b": -1})
    assert map_groups(tmp_path) == {"a": 0}


def test_the_map_options_without_a_map_are_refused_with_a_code(tmp_path):
    pdir, project = build(tmp_path, balanced())
    for options in ({"group_by": "cluster"}, {"balance_map": True}):
        with pytest.raises(CodedError) as caught:
            plan(pdir, project, **options)
        assert caught.value.code == "split_no_map"
    assert plan(pdir, project).map_groups == 0


def test_balance_map_spreads_every_map_group_over_the_parts(tmp_path):
    spec = {f"i{k:03d}": ["a"] for k in range(100)}  # one class: only the map tells the scenes apart
    pdir, project = build(tmp_path, spec)
    groups = {i: (0 if n < 80 else 1) for n, i in enumerate(spec)}  # a scene of 20 images
    save_map(pdir, groups)
    where = part_of(plan(pdir, project, balance_map=True))
    assert Counter(where[i] for i, g in groups.items() if g == 1) == {"train": 14, "val": 4, "test": 2}
    off = dict(groups)
    off.pop("i000")
    save_map(pdir, off)
    assert {"code": "map_incomplete", "images": 1} in plan(pdir, project, balance_map=True).warnings


def test_leaks_of_a_cut_video_are_reported_in_the_preview_and_the_version(tmp_path):
    videos = dict.fromkeys(balanced(), "v1")
    pdir, project = build(tmp_path, balanced(), videos=videos, fps=1)
    Manifest(pdir).update({i: {"phash": "0" * 16} for i in videos})  # every frame looks the same
    p = plan(pdir, project, gap_seconds=0.5)
    assert any(v["split"] for v in p.videos)
    leaks = p.preview()["leaks"]
    assert leaks["pairs"] > 0 and leaks["checked"] == ["exact", "phash"]
    assert all(e["video"] and e["parts"][0] != e["parts"][1] for e in leaks["examples"])
    assert {"code": "split_leaks", "pairs": leaks["pairs"], "images": leaks["images"]} in p.warnings
    store = DatasetStore(pdir)
    summary = store.create(p)
    assert summary["leaks"] == leaks and store.get(summary["version"])["leaks"] == leaks
    whole = plan(pdir, project, videos="whole", split={"train": 100, "val": 0, "test": 0})
    assert whole.leaks["pairs"] == 0 and not [w for w in whole.warnings if w["code"] == "split_leaks"]


def test_leaks_between_folds_use_fold_names(tmp_path):
    pdir, project = build(tmp_path, balanced(40))
    Manifest(pdir).update({"i000": {"phash": "0" * 16}, "i020": {"phash": "0" * 16}})
    found = False
    for seed in range(6):
        p = plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 0}, seed=seed)
        where = {i: f"fold{n}" for n, f in enumerate(p.folds) for i in f}
        apart = where.get("i000") != where.get("i020")
        assert p.leaks["pairs"] == int(apart)
        if apart:
            found = True
            assert set(p.leaks["examples"][0]["parts"]) == {where["i000"], where["i020"]}
    assert found


def test_a_version_made_before_the_leak_check_has_no_report(tmp_path):
    pdir, project = build(tmp_path, balanced(20))
    store = DatasetStore(pdir)
    number = store.create(plan(pdir, project))["version"]
    path = pdir / "datasets" / f"v{number}.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data.pop("leaks")
    write_json(path, data)
    assert store.get(number)["leaks"] is None


def test_a_pose_version_freezes_the_keypoint_schema_of_the_project(tmp_path):
    def pose():
        return [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(3)])]

    pdir, project = build_with(tmp_path, "keypoints", {f"p{k:02d}": pose() for k in range(14)})
    schema = {"names": ["nose", "l", "r"], "flip_pairs": [[1, 2]], "skeleton": [[0, 1]]}
    named = ProjectStore(pdir.parent).update(
        project.id, keypoint_names=schema["names"], keypoint_flip_pairs=[[1, 2]], keypoint_skeleton=[[0, 1]]
    )
    store = DatasetStore(pdir)
    store.create(plan(pdir, named))
    ProjectStore(pdir.parent).update(
        project.id, keypoint_flip_pairs=[]
    )  # later changes leave the version alone
    assert store.read(1)["keypoints"] == schema


def test_a_version_of_another_task_has_no_keypoint_schema(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    DatasetStore(pdir).create(plan(pdir, project))
    assert DatasetStore(pdir).read(1)["keypoints"] is None


def test_a_version_freezes_the_label_attributes_of_the_project(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    attributes = [{"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["a"]}]
    named = ProjectStore(pdir.parent).update(project.id, attributes=attributes)
    store = DatasetStore(pdir)
    store.create(plan(pdir, named))
    ProjectStore(pdir.parent).update(project.id, attributes=[])  # later changes leave the version alone
    (frozen,) = store.read(1)["attributes"]
    assert (frozen["name"], frozen["default"], frozen["options"]) == ("color", "red", ["red", "blue"])


def test_a_version_of_a_project_without_attributes_has_an_empty_list(tmp_path):
    pdir, project = build(tmp_path, balanced(30))
    DatasetStore(pdir).create(plan(pdir, project))
    assert DatasetStore(pdir).read(1)["attributes"] == []


def test_poses_with_another_number_of_points_than_the_project_names_are_left_out(tmp_path):
    """#992: the split took the most common count of the labels, so 4 points passed in a project of 3."""
    pose = [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(4)])]
    pdir, project = build_with(tmp_path, "keypoints", {f"p{k:02d}": list(pose) for k in range(14)})
    named = ProjectStore(pdir.parent).update(project.id, keypoint_names=["a", "b", "c"])
    with pytest.raises(CodedError) as caught:
        plan(pdir, named)
    assert caught.value.code == "no_usable_labels"
