"""Tests of ``workers/sampling_weights.py``."""

import pytest
from worker_loader import load_worker


@pytest.fixture(scope="module")
def sampling_weights():
    return load_worker("sampling_weights")


@pytest.fixture(scope="module")
def torch():
    return pytest.importorskip("torch")


def test_class_weights_none_and_empty_give_no_weights(sampling_weights):
    assert sampling_weights.class_weights([5, 1], "none") is None
    assert sampling_weights.class_weights([0, 0], "inverse") is None
    with pytest.raises(ValueError, match="Unknown class weights"):
        sampling_weights.class_weights([1, 1], "median")


def test_inverse_class_weights_are_capped_and_have_mean_one(sampling_weights):
    weights = sampling_weights.class_weights([100, 50, 1], "inverse")
    assert sum(weights) / 3 == pytest.approx(1.0)
    assert weights[0] < weights[1] < weights[2]
    assert max(weights) / min(weights) == pytest.approx(
        sampling_weights.WEIGHT_CAP
    )  # 100x rarer, capped at 10x
    assert sampling_weights.class_weights([10, 10], "inverse") == pytest.approx([1.0, 1.0])
    absent = sampling_weights.class_weights([10, 0, 5], "inverse")
    assert absent[1] == max(absent)  # a class with no example takes the heaviest weight


def test_balanced_sampling_draws_every_class_about_as_often(sampling_weights, torch):
    groups = [[0]] * 90 + [[1]] * 9 + [[2]]  # 90 %, 9 % and 1 % of the images
    weights = sampling_weights.sample_weights(groups, "balanced")
    generator = torch.Generator().manual_seed(0)
    drawn = [0, 0, 0]
    for _ in range(30):  # 30 epochs of 100 draws
        for index in sampling_weights.weighted_sampler(weights, generator):
            drawn[groups[index][0]] += 1
    shares = [n / sum(drawn) for n in drawn]
    assert all(abs(share - 1 / 3) < 0.05 for share in shares), shares
    assert len(list(sampling_weights.weighted_sampler(weights, generator))) == len(
        groups
    )  # the epoch keeps its length


def test_balanced_weights_follow_the_rarest_class_and_the_background(sampling_weights):
    groups = [[0], [0], [0, 1], []]
    assert sampling_weights.sample_weights(groups, "balanced") == [1 / 3, 1 / 3, 1.0, 1.0]
    assert (
        sampling_weights.sample_weights(groups, "uniform") is None
        and sampling_weights.sample_weights([], "balanced") is None
    )
    with pytest.raises(ValueError, match="Unknown sampling"):
        sampling_weights.sample_weights(groups, "oversample")


def test_repeat_factor_repeats_only_the_images_of_rare_classes(sampling_weights):
    groups = [[0]] * 98 + [[0, 1]] + [[]]  # class 1 is in 1 % of the images
    weights = sampling_weights.sample_weights(groups, "repeat_factor", threshold=0.1)
    assert weights[0] == 1.0 and weights[-1] == 1.0
    assert weights[98] == pytest.approx((0.1 / 0.01) ** 0.5)


def test_describe_sampling(sampling_weights):
    assert "uniform" in sampling_weights.describe_sampling("uniform", None)
    assert "balanced" in sampling_weights.describe_sampling(
        "balanced", [1.0, 4.0]
    ) and " 4 times" in sampling_weights.describe_sampling("balanced", [1.0, 4.0])


@pytest.mark.parametrize(
    ("count", "batch_size", "train", "drop"),
    [
        (5, 4, True, True),  # 4 + 1: the single image is dropped
        (9, 4, True, True),
        (5, 4, False, False),  # evaluation keeps every image
        (8, 4, True, False),
        (6, 4, True, False),
        (1, 4, True, False),  # no full batch would remain
        (3, 1, True, False),
    ],
)
def test_the_training_loader_drops_a_last_batch_of_one_image(
    sampling_weights, count, batch_size, train, drop
):
    assert sampling_weights.drop_last_batch(count, batch_size, train) is drop
