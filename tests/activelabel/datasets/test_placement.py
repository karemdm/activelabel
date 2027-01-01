"""placement: the stratification of groups into parts."""

import random
from collections import Counter

import pytest
from dataset_cases import (
    KINDS,
    SHARES,
    class_counts,
    kl_divergence,
    random_assign,
    synthetic,
)

from activelabel.datasets.groups import Group, build_groups
from activelabel.datasets.placement import assign, keep_each_class, whole_counts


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
            assert all(class_counts(out[p])["rare"] >= 1 for p in SHARES), (n, seed)


def test_a_class_in_fewer_groups_than_parts_stays_in_training():
    """A rare class that shares its groups with a common one goes to training, not after the common class.

    Five camera groups of about four images, every image with a person: the groups of the classes held by one
    or two cameras went to validation and test (the part still lacking "person"), and training lost them.
    """
    cams = [
        Group(["a0", "a1", "a2", "a3", "a4"], Counter({"person": 4, "airplane": 1, "car": 1})),
        Group(["b0", "b1", "b2"], Counter({"person": 3, "bicycle": 1})),
        Group(["m0", "m1", "m2", "m3", "m4"], Counter({"person": 4, "motorcycle": 2, "train": 1})),
        Group(["t0", "t1", "t2", "t3"], Counter({"person": 2, "truck": 2, "train": 1, "car": 2})),
        Group(["u0", "u1", "u2"], Counter({"person": 2, "truck": 1, "car": 1})),
        Group(["p0"], Counter({"person": 1})),
    ]
    for seed in range(10):
        out = assign(cams, SHARES, random.Random(seed))
        train = class_counts(out["train"])
        assert all(train[c] for c in ("airplane", "bicycle", "motorcycle", "train", "truck", "car")), seed
        assert all(out[p] for p in SHARES), seed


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


@pytest.mark.parametrize(
    ("split", "sizes"),
    [
        ((0.7, 0.2, 0.1), (6, 1, 1)),
        ((0.4, 0.3, 0.3), (3, 3, 2)),
        ((0.6, 0.4, 0.0), (5, 3, 0)),
        ((0.1, 0.8, 0.1), (1, 6, 1)),
    ],
)
def test_rare_classes_never_empty_a_requested_part(split, sizes):
    """Every image with a class of its own: the parts still follow the shares, none left empty (#1770)."""
    shares = {p: s for p, s in zip(("train", "val", "test"), split, strict=True) if s > 0}
    groups = [Group([f"i{k}"], Counter({f"only{k}": 1, "person": 1})) for k in range(8)]
    for seed in range(10):
        out = assign(groups, shares, random.Random(seed))
        got = tuple(sum(len(g.images) for g in out.get(p, [])) for p in ("train", "val", "test"))
        assert all(n >= 1 for n, s in zip(got, split, strict=True) if s > 0), (split, seed, got)
        assert all(abs(n - want) <= 1 for n, want in zip(got, sizes, strict=True)), (split, seed, got)
        assert all(class_counts(out[p])["person"] for p in shares)  # in every image: in every part


def test_whole_counts_follow_the_largest_remainders():
    assert whole_counts(8, {"train": 0.7, "val": 0.2, "test": 0.1}) == {"train": 6, "val": 1, "test": 1}
    assert whole_counts(18, {"train": 0.7, "val": 0.2, "test": 0.1}) == {"train": 13, "val": 3, "test": 2}
    assert whole_counts(10, {"pool": 0.5, "test": 0.5}) == {"pool": 5, "test": 5}
    assert whole_counts(18, {"train": 0.01, "val": 0.98, "test": 0.01}) == {"train": 1, "val": 16, "test": 1}
    assert whole_counts(1, {"train": 0.5, "val": 0.5}) == {"train": 1, "val": 0}


def _pool_and_test(groups: list[Group], **kwargs) -> dict[str, list[Group]]:
    """The test part and the rest, as the count of the groups left for K-fold asks for them."""
    return assign(groups, {"pool": 0.9, "test": 0.1}, random.Random(3), rest="pool", **kwargs)


@pytest.mark.parametrize("count", [3, 40])
def test_a_count_stops_the_placing_once_the_part_reaches_it(count):
    """A count of the groups left for the folds places only what it needs (#3274), with the same choices."""
    groups = [Group([f"i{k}"], Counter({f"c{k % 7}": 1})) for k in range(30)]
    full = _pool_and_test(groups)
    cut = _pool_and_test(groups, enough=("pool", count))
    assert len(cut["pool"]) == min(count, len(full["pool"]))
    assert cut["pool"] == full["pool"][: len(cut["pool"])]  # the same groups, in the same order


def multi_label(seed):
    """128 images with 1 to 4 classes each out of 80, Zipf weights (the case of #4437)."""
    rng = random.Random(seed)
    names = [f"c{k}" for k in range(80)]
    weights = [1 / (k + 1) for k in range(80)]
    images = [f"i{n:03d}" for n in range(128)]
    classes_of = {i: set(rng.choices(names, weights, k=rng.randint(1, 4))) for i in images}
    return images, classes_of


def test_every_class_keeps_a_training_image_in_a_multi_label_split():
    lost = 0
    for seed in range(50):
        images, classes_of = multi_label(seed)
        out = assign(build_groups(images, {}, {}, classes_of), SHARES, random.Random(seed), rest="train")
        trained = {c for g in out["train"] for c in g.classes}
        lost += len({c for s in classes_of.values() for c in s} - trained)
        placed = sorted(i for gs in out.values() for g in gs for i in g.images)
        assert placed == images  # nothing lost nor repeated
    assert lost == 0


def test_the_smallest_group_holding_a_lost_class_goes_back_to_train():
    big = Group(["v1", "v2", "v3"], Counter({"a": 3, "b": 1}))
    small = Group(["w1"], Counter({"b": 1}))
    other = Group(["z1"], Counter({"b": 1}))
    out = {"train": [Group(["x"], Counter({"a": 1}))], "val": [big, small], "test": [other]}
    keep_each_class(out, "train", set(), ["train", "val", "test"])
    assert small in out["train"] and out["val"] == [big] and out["test"] == [other]


def test_a_pinned_group_never_moves_back_to_train():
    classes_of = {"old": {"b"}, "n1": {"a"}, "n2": {"a"}}
    groups = build_groups(list(classes_of), {}, {}, classes_of)
    old = next(g for g in groups if g.images == ["old"])
    out = assign(
        [g for g in groups if g is not old], SHARES, random.Random(0), "train", pinned={"val": [old]}
    )
    assert old in out["val"]
    assert all("b" not in g.classes for g in out["train"])


def test_with_folds_a_class_never_lives_in_one_fold_only():
    lost = 0
    folds = {str(n): 0.2 for n in range(5)}
    for seed in range(50):
        images, classes_of = multi_label(seed)
        out = assign(build_groups(images, {}, {}, classes_of), folds, random.Random(seed))
        count = Counter(c for gs in out.values() for g in gs for c in set(g.classes))  # groups per class
        for gs in out.values():
            held = Counter(c for g in gs for c in set(g.classes))
            lost += sum(1 for c, n in held.items() if n == count[c] and n > 1)
    assert lost == 0
