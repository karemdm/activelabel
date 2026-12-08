"""The split: stratification of groups into parts."""

import random
from collections import Counter

import pytest
from dataset_cases import (
    KINDS,
    SHARES,
    balanced,
    build,
    build_with,
    class_counts,
    codes,
    kl_divergence,
    plan,
    random_assign,
    synthetic,
    video_case,
)

from activelabel.core.errors import CodedError
from activelabel.datasets.groups import Group, build_groups
from activelabel.datasets.splitter import assign
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label
from activelabel.workspace.projects import ProjectStore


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


def test_split_is_deterministic(tmp_path):
    pdir, project = video_case(tmp_path)
    one, two = plan(pdir, project, seed=3), plan(pdir, project, seed=3)
    assert one.parts == two.parts and one.videos == two.videos and one.fingerprint() == two.fingerprint()
    assert one.options.as_dict()["videos"] == "auto" and one.options.as_dict()["gap_seconds"] == 0.5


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


def test_kfold_with_too_few_groups_says_how_many(tmp_path):
    pdir, project = build(tmp_path, {"a": ["a"], "b": ["b"]})
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, kfold=3)
    assert caught.value.code == "kfold_too_few_groups" and caught.value.params == {"groups": 2, "folds": 3}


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


def test_poses_with_another_number_of_points_than_the_project_names_are_left_out(tmp_path):
    """#992: the split took the most common count of the labels, so 4 points passed in a project of 3."""
    pose = [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(4)])]
    pdir, project = build_with(tmp_path, "keypoints", {f"p{k:02d}": list(pose) for k in range(14)})
    named = ProjectStore(pdir.parent).update(project.id, keypoint_names=["a", "b", "c"])
    with pytest.raises(CodedError) as caught:
        plan(pdir, named)
    assert caught.value.code == "no_usable_labels"
