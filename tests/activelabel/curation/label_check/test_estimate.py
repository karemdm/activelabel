import numpy as np
import pytest

from activelabel.curation.label_check import estimate

DIM = 16


def clusters(per_class=8, classes=3, noise=0.05, seed=1):
    """Embeddings of well separated classes: each class around its own axis."""
    rng = np.random.default_rng(seed)
    vectors, labels = [], []
    for c in range(classes):
        centre = np.zeros(DIM)
        centre[c] = 1.0
        vectors.append(centre + noise * rng.standard_normal((per_class, DIM)))
        labels += [f"c{c}"] * per_class
    ids = [f"img{n:03d}" for n in range(len(labels))]
    return ids, np.vstack(vectors).astype(np.float32), labels


def test_unit_rows_scales_to_length_one_and_keeps_zero_rows():
    rows = estimate.unit_rows(np.array([[3.0, 4.0], [0.0, 0.0]]))
    assert np.allclose(rows, [[0.6, 0.8], [0.0, 0.0]])


def test_one_hot():
    assert np.array_equal(estimate.one_hot(np.array([1, 0]), 3), [[0, 1, 0], [1, 0, 0]])


@pytest.mark.parametrize("dim", [2, 40])  # the primal form and, with more dimensions than examples, the dual
def test_ridge_fit_separates_the_classes(dim):
    rng = np.random.default_rng(0)
    x = rng.standard_normal((12, dim))
    y = (x[:, 0] > 0).astype(np.int64)
    x[:, 0] += np.where(y == 1, 3.0, -3.0)
    coef, intercept = estimate.ridge_fit(x, y, 2)
    assert coef.shape == (dim, 2) and intercept.shape == (2,)
    assert np.array_equal((x @ coef + intercept).argmax(axis=1), y)


def test_knn_votes_weight_by_cosine_and_skip_masked_examples():
    sims = np.array([[0.9, 0.3, -np.inf, 0.95]])
    y = np.array([0, 1, 1, 1])
    votes = estimate.knn_votes(sims, y, 2, k=2)  # the two best allowed: 0.95 (class 1) and 0.9 (class 0)
    assert np.allclose(votes, [[0.9 / 1.85, 0.95 / 1.85]])


def test_knn_votes_are_even_among_neighbours_with_no_positive_cosine_and_split_when_none_may_vote():
    y = np.array([0, 1, 1])
    flat = estimate.knn_votes(np.array([[-0.2, -0.1, -np.inf]]), y, 2, k=3)
    assert np.allclose(flat, [[0.5, 0.5]])  # the masked one does not vote
    none = estimate.knn_votes(np.full((1, 3), -np.inf), y, 3, k=2)
    assert np.allclose(none, [[1 / 3, 1 / 3, 1 / 3]])


def test_groups_of_maps_a_duplicate_to_the_image_it_repeats():
    assert estimate.groups_of(["a", "b", "c"], {"b": "a"}) == ["a", "a", "c"]


def test_groups_of_joins_the_frames_of_a_video_and_their_near_duplicates():
    """#4438: frames of one video are one group, glued to the near-duplicates of any of them."""
    ids = ["f1", "f2", "f3", "x", "y"]
    groups = estimate.groups_of(ids, {"x": "f3"}, {"f1": "V", "f2": "V", "f3": "V"})
    assert groups == ["f1", "f1", "f1", "f1", "y"]


def copied_label_on_video_frames(seed=0):
    """60 embeddings in 3 classes plus 4 almost equal frames of an ``a`` scene, all labeled ``b`` (#4438)."""
    rng = np.random.default_rng(seed)
    centres = np.eye(3, DIM)
    vectors = [centres[c] + 0.1 * rng.standard_normal((20, DIM)) for c in range(3)]
    scene = centres[0] + 0.05 * rng.standard_normal(DIM)
    vectors.append(scene + 0.01 * rng.standard_normal((4, DIM)))
    labels = [name for name in "abc" for _ in range(20)] + ["b"] * 4
    ids = [f"img{n:03d}" for n in range(len(labels))]
    return ids, np.vstack(vectors).astype(np.float32), labels


def test_frames_of_one_video_with_a_copied_wrong_label_do_not_vouch_for_each_other():
    """#4438: each frame alone, 4 frames confirm their copied label; as one video they are flagged."""
    ids, vectors, labels = copied_label_on_video_frames()
    frames = ids[-4:]
    alone = estimate.estimate_rows(ids, vectors, labels, ids)
    assert alone is not None and all(alone[i]["own"] > 0.3 and not alone[i]["issue"] for i in frames)
    groups = estimate.groups_of(ids, {}, {i: "V" for i in frames})
    rows = estimate.estimate_rows(ids, vectors, labels, groups)
    assert rows is not None
    assert all(rows[i]["own"] < 0.1 and rows[i]["issue"] and rows[i]["suggested"] == "a" for i in frames)


def test_enough_needs_two_classes_with_three_groups_each():
    labels = ["x"] * 3 + ["y"] * 3
    assert estimate.enough(labels, ["1", "2", "3", "4", "5", "6"])
    assert not estimate.enough(labels, ["1", "2", "3", "4", "5", "5"])  # y has two groups only
    assert not estimate.enough(["x"] * 6, [str(n) for n in range(6)])  # a single class
    assert estimate.groups_per_class(labels, ["1", "1", "2", "4", "5", "6"]) == {"x": 2, "y": 3}


def test_folds_keep_whole_groups_together_and_are_deterministic():
    groups = [f"g{n // 3}" for n in range(30)]  # 10 groups of 3
    fold = estimate.folds_of(groups, 5)
    for n in range(0, 30, 3):
        assert len(set(fold[n : n + 3].tolist())) == 1
    assert sorted(set(fold.tolist())) == [0, 1, 2, 3, 4]
    assert np.array_equal(fold, estimate.folds_of(groups, 5))


def test_head_probabilities_are_out_of_fold_shares():
    _, vectors, labels = clusters()
    y = np.array([int(name[1]) for name in labels])
    x = estimate.unit_rows(vectors)
    shares = estimate.head_probabilities(x, y, 3, [str(n) for n in range(len(y))])
    assert np.allclose(shares.sum(axis=1), 1.0)
    assert np.array_equal(shares.argmax(axis=1), y)


def test_head_probabilities_are_even_where_the_other_folds_have_a_single_class():
    x = estimate.unit_rows(np.eye(4))
    shares = estimate.head_probabilities(x, np.array([0, 0, 1, 1]), 2, ["a", "a", "b", "b"])
    assert np.allclose(shares, 0.5)  # two folds, each the only group of its class


def test_neighbours_of_the_own_group_never_vote():
    x = estimate.unit_rows(np.array([[1.0, 0.0], [1.0, 0.0], [0.0, 1.0], [0.0, 1.0]]))
    y = np.array([0, 0, 1, 1])
    votes, has = estimate.neighbour_probabilities(x, y, 2, ["a", "a", "b", "c"])
    assert has.all()
    assert np.allclose(votes[0], [0.0, 1.0])  # its twin is out: only the class-1 images are left to vote
    assert np.allclose(votes[2], [0.0, 1.0])


def test_an_image_whose_group_is_everything_has_no_neighbour():
    x = estimate.unit_rows(np.eye(3))
    _, has = estimate.neighbour_probabilities(x, np.array([0, 1, 1]), 2, ["g", "g", "g"])
    assert not has.any()


def test_the_similarities_in_chunks_give_the_same_votes(monkeypatch):
    _, vectors, labels = clusters()
    y = np.array([int(name[1]) for name in labels])
    x = estimate.unit_rows(vectors)
    groups = [str(n // 2) for n in range(len(y))]
    whole = estimate.neighbour_probabilities(x, y, 3, groups)
    monkeypatch.setattr(estimate, "CHUNK", 5)
    chunked = estimate.neighbour_probabilities(x, y, 3, groups)
    assert np.allclose(whole[0], chunked[0]) and np.array_equal(whole[1], chunked[1])


def test_probabilities_add_up_to_one():
    _, vectors, labels = clusters()
    y = np.array([int(name[1]) for name in labels])
    probs, has = estimate.probabilities(vectors, y, 3, [str(n) for n in range(len(y))])
    assert has.all() and np.allclose(probs.sum(axis=1), 1.0)


def test_a_mislabelled_image_is_flagged_with_its_true_class():
    ids, vectors, labels = clusters()
    labels[3] = "c2"  # an image of c0 labeled c2
    rows = estimate.estimate_rows(ids, vectors, labels, ids)
    assert rows is not None and set(rows) == set(ids)
    assert rows[ids[3]]["issue"] is True and rows[ids[3]]["suggested"] == "c0"
    assert rows[ids[3]]["mistakenness"] > 0.5
    assert rows[ids[3]]["own"] < rows[ids[3]]["confidence"]  # c2 gets less than the suggested c0
    assert [i for i, row in rows.items() if row["issue"]] == [ids[3]]
    clean = rows[ids[0]]
    assert clean["mistakenness"] < 0.5 and clean["issue"] is False
    assert clean["missing"] == 0 and clean["spurious"] == 0 and clean["hardness"] >= 0


def test_a_duplicate_with_the_same_wrong_label_does_not_vouch_for_its_twin():
    ids, vectors, labels = clusters()
    vectors[4] = vectors[3]  # a copy of image 3, with the same wrong label
    labels[3] = labels[4] = "c2"
    groups = estimate.groups_of(ids, {ids[4]: ids[3]})
    rows = estimate.estimate_rows(ids, vectors, labels, groups)
    assert rows is not None
    assert rows[ids[3]]["issue"] and rows[ids[4]]["issue"]
    assert rows[ids[3]]["suggested"] == rows[ids[4]]["suggested"] == "c0"


def test_without_enough_data_there_are_no_rows():
    ids, vectors, labels = clusters(per_class=3, classes=2)
    groups = estimate.groups_of(ids, {ids[1]: ids[0]})  # c0 has two groups left
    assert estimate.estimate_rows(ids, vectors, labels, groups) is None
    assert estimate.estimate_rows(ids, vectors, labels, ids) is not None
