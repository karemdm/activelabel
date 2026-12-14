import numpy as np

from activelabel.active_learning import diversity

CENTERS = np.array([[0.0, 0.0, 0.0], [10.0, 0.0, 0.0], [0.0, 10.0, 0.0]])


def clusters(per_cluster=4, seed=0):
    """Points around three far-apart centres (cluster of row k: ``k // per_cluster``), cluster 0 first."""
    rng = np.random.default_rng(seed)
    rows = [centre + rng.normal(0, 0.05, 3) for centre in CENTERS for _ in range(per_cluster)]
    return np.array(rows)


def cluster_of(index, per_cluster=4):
    return index // per_cluster


def test_reduce_leaves_small_dimensions_alone():
    vectors = np.random.default_rng(0).normal(size=(10, 5))
    assert np.array_equal(diversity.reduce(vectors), vectors)
    assert diversity.reduce(vectors).dtype == np.float64


def test_reduce_keeps_exactly_the_limit_untouched():
    vectors = np.random.default_rng(0).normal(size=(10, diversity.REDUCED_DIMS))
    assert diversity.reduce(vectors).shape == (10, diversity.REDUCED_DIMS)


def test_reduce_brings_many_dimensions_down_to_the_limit():
    vectors = np.random.default_rng(0).normal(size=(80, 120))
    assert diversity.reduce(vectors).shape == (80, diversity.REDUCED_DIMS)


def test_reduce_cannot_have_more_components_than_points():
    vectors = np.random.default_rng(0).normal(size=(30, 100))
    assert diversity.reduce(vectors).shape == (30, 30)


def test_reduce_keeps_a_single_point_as_it_is():
    vectors = np.random.default_rng(0).normal(size=(1, 100))
    assert diversity.reduce(vectors).shape == (1, 100)


def test_reduce_is_deterministic_for_a_seed():
    vectors = np.random.default_rng(0).normal(size=(80, 120))
    assert np.allclose(diversity.reduce(vectors, seed=3), diversity.reduce(vectors, seed=3))


def test_nearest_distance_to_the_closest_center():
    points = np.array([[0.0, 0.0], [3.0, 4.0], [10.0, 0.0]])
    centers = np.array([[0.0, 0.0], [10.0, 0.0]])
    assert np.allclose(diversity.nearest_distance(points, centers), [0.0, 5.0, 0.0])


def test_nearest_distance_without_centers_is_infinite():
    out = diversity.nearest_distance(np.ones((3, 2)), np.empty((0, 2)))
    assert out.shape == (3,) and np.isinf(out).all()


def test_nearest_distance_works_across_blocks(monkeypatch):
    monkeypatch.setattr(diversity, "BLOCK", 2)
    points = np.array([[float(k), 0.0] for k in range(7)])
    assert np.allclose(diversity.nearest_distance(points, np.array([[0.0, 0.0]])), np.arange(7.0))


def test_k_center_greedy_picks_one_point_per_separated_cluster():
    picks = diversity.k_center_greedy(clusters(), 3)
    assert sorted(cluster_of(k) for k in picks) == [0, 1, 2]


def test_k_center_greedy_starts_at_the_first_point_without_centers():
    assert diversity.k_center_greedy(clusters(), 3)[0] == 0
    points = clusters()[::-1].copy()  # the first row now belongs to the last cluster
    assert diversity.k_center_greedy(points, 1) == [0]


def test_k_center_greedy_avoids_the_cluster_the_centers_cover():
    picks = diversity.k_center_greedy(clusters(), 2, centers=CENTERS[:1])
    assert sorted(cluster_of(k) for k in picks) == [1, 2]


def test_k_center_greedy_with_centers_in_two_clusters_picks_the_third():
    picks = diversity.k_center_greedy(clusters(), 1, centers=CENTERS[:2])
    assert cluster_of(picks[0]) == 2


def test_k_center_greedy_with_more_wanted_than_points_gives_every_point_once():
    points = clusters(per_cluster=2)
    picks = diversity.k_center_greedy(points, 100)
    assert sorted(picks) == list(range(len(points)))


def test_k_center_greedy_never_repeats_a_point():
    picks = diversity.k_center_greedy(clusters(), 9)
    assert len(set(picks)) == 9


def test_k_center_greedy_with_count_zero_or_no_points_picks_nothing():
    assert diversity.k_center_greedy(clusters(), 0) == []
    assert diversity.k_center_greedy(np.empty((0, 3)), 5) == []


def test_cluster_balanced_picks_one_per_cluster():
    picks = diversity.cluster_balanced(clusters(), 3)
    assert sorted(cluster_of(k) for k in picks) == [0, 1, 2]


def test_cluster_balanced_takes_the_most_uncertain_inside_a_cluster():
    uncertainty = np.zeros(12)
    uncertainty[[2, 6, 11]] = 1.0
    picks = diversity.cluster_balanced(clusters(), 3, uncertainty)
    assert sorted(picks) == [2, 6, 11]


def test_cluster_balanced_without_uncertainty_takes_the_most_typical_point():
    points = np.array([[0.0, 0.0], [0.2, 0.0], [-0.2, 0.0], [20.0, 0.0], [20.2, 0.0], [19.8, 0.0]])
    assert sorted(diversity.cluster_balanced(points, 2)) == [0, 3]  # the points at the middle of each group


def test_cluster_balanced_gives_the_biggest_cluster_first():
    points = np.vstack([clusters(per_cluster=1)[:1], clusters(per_cluster=5)[5:10]])  # 1 point, then 5 points
    picks = diversity.cluster_balanced(points, 2)
    assert picks[0] >= 1 and picks[1] == 0


def test_cluster_balanced_is_the_same_twice_with_the_same_seed():
    points = np.random.default_rng(5).normal(size=(40, 6))
    assert diversity.cluster_balanced(points, 5, seed=1) == diversity.cluster_balanced(points, 5, seed=1)


def test_cluster_balanced_with_as_many_picks_as_points_gives_every_point():
    assert diversity.cluster_balanced(clusters(per_cluster=1), 3) == [0, 1, 2]
    assert diversity.cluster_balanced(clusters(per_cluster=1), 10) == [0, 1, 2]


def test_cluster_balanced_with_count_zero_picks_nothing():
    assert diversity.cluster_balanced(clusters(), 0) == []


def test_one_per_group_keeps_the_first_image_of_each_group_in_order():
    duplicate_of = {"b": "a", "c": "a", "e": "d"}
    assert diversity.one_per_group(["b", "a", "c", "d", "e", "f"], duplicate_of) == ["b", "d", "f"]
    assert diversity.one_per_group(["a", "b"], {}) == ["a", "b"]


def blob_and_outlier():
    """30 points packed at x=10, one lone point at the centroid of the set, 10 scattered points at x=-30."""
    rng = np.random.default_rng(1)
    blob = np.column_stack([10 + rng.normal(0, 0.05, 30), rng.normal(0, 0.05, 30)])
    scattered = np.column_stack([np.full(10, -30.0), np.linspace(-9, 9, 10)])
    return np.vstack([blob, [[0.0, 0.0]], scattered])


def test_typical_pick_is_the_dense_point_not_the_one_closest_to_the_centre():
    points = blob_and_outlier()
    closest_to_centre = int(np.argmin(np.linalg.norm(points - points.mean(axis=0), axis=1)))
    assert closest_to_centre == 30  # what a k-means centre pick would take: the lone point
    pick = diversity.typical_by_cluster(points, np.zeros(len(points), dtype=int), 1)
    assert pick[0] < 30  # a point of the dense blob


def test_density_is_higher_inside_the_blob_than_for_the_lone_point():
    density = diversity.density(blob_and_outlier())
    assert density[:30].min() > 10 * density[30]
    assert list(diversity.density(np.zeros((1, 2)))) == [1.0]


def test_shares_follow_the_square_root_of_the_size_and_add_up():
    assert diversity.shares([36, 4], 8) == [6, 2]
    assert diversity.shares([100, 25, 4], 17) == [10, 5, 2]
    for sizes, count in [([50, 20, 3, 3, 1], 12), ([10, 10, 10], 30), ([2, 2], 4)]:
        given = diversity.shares(sizes, count)
        assert sum(given) == count and all(1 <= g <= s for g, s in zip(given, sizes, strict=True))


def test_shares_never_give_a_cluster_more_than_its_size():
    assert diversity.shares([100, 2], 20) == [18, 2]


def test_shares_with_fewer_picks_than_clusters_go_to_the_biggest():
    assert diversity.shares([9, 4, 1], 2) == [1, 1, 0]


def test_typical_by_cluster_gives_every_cluster_one_pick_and_leaves_noise_out():
    points = np.vstack([clusters(per_cluster=6), [[50.0, 50.0, 50.0]] * 3])
    groups = np.array([0] * 6 + [1] * 6 + [2] * 6 + [-1] * 3)
    picks = diversity.typical_by_cluster(points, groups, 3)
    assert sorted(int(groups[k]) for k in picks) == [0, 1, 2]
    assert not set(diversity.typical_by_cluster(points, groups, 99)) & {18, 19, 20}  # noise is never picked
    assert len(diversity.typical_by_cluster(points, groups, 99)) == 18


def test_typical_by_cluster_asks_more_from_the_bigger_clusters_and_lists_them_first():
    rng = np.random.default_rng(2)
    points = np.vstack([rng.normal(0, 1, (36, 2)), rng.normal(20, 1, (4, 2))])
    groups = np.array([0] * 36 + [1] * 4)
    picks = diversity.typical_by_cluster(points, groups, 8)
    assert [int(groups[k]) for k in picks].count(0) == 6 and int(groups[picks[0]]) == 0
    assert int(groups[picks[1]]) == 1 and len(set(picks)) == 8


def test_typical_picks_of_one_cluster_are_not_neighbours():
    rng = np.random.default_rng(3)
    points = np.vstack([rng.normal(0, 0.01, (20, 2)), rng.normal(5, 0.01, (20, 2))])  # two blobs, one cluster
    picks = diversity.typical_by_cluster(points, np.zeros(40, dtype=int), 2)
    assert sorted(k // 20 for k in picks) == [0, 1]


def test_typical_by_cluster_with_nothing_to_pick():
    points = clusters()
    assert diversity.typical_by_cluster(points, np.zeros(len(points), dtype=int), 0) == []
    assert diversity.typical_by_cluster(points, np.full(len(points), -1), 3) == []


def test_typical_by_cluster_is_deterministic():
    points = np.random.default_rng(5).normal(size=(60, 4))
    groups = np.random.default_rng(6).integers(0, 4, 60)
    assert diversity.typical_by_cluster(points, groups, 9) == diversity.typical_by_cluster(points, groups, 9)
