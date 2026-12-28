import json
import os
import threading
from functools import partial, partialmethod

import numpy as np
import pytest

from activelabel.images import similarity_index as similarity


def blobs(sizes, dims=16, seed=0):
    """Rows around one far-apart center per group, with the true group of each row."""
    rng = np.random.default_rng(seed)
    rows, truth = [], []
    for group, size in enumerate(sizes):
        centre = np.zeros(dims)
        centre[group] = 10.0
        rows.append(centre + rng.normal(0, 0.1, (size, dims)))
        truth += [group] * size
    return np.vstack(rows), np.array(truth)


def test_the_groups_follow_the_blobs_largest_first():
    vectors, truth = blobs([12, 8, 5])
    labels = similarity.find_groups(vectors)
    assert sorted(set(labels.tolist())) == [0, 1, 2]
    for group in range(3):  # each blob is one group, and group 0 is the largest
        assert len(set(labels[truth == group].tolist())) == 1
    assert labels[truth == 0][0] == 0 and labels[truth == 2][0] == 2


def test_many_well_separated_blobs_are_all_found():
    vectors, truth = blobs([6] * 14, dims=16)  # more than the 8 groups the search used to stop at
    labels = similarity.find_groups(vectors)
    assert len(set(labels.tolist())) == 14
    assert all(len(set(labels[truth == g].tolist())) == 1 for g in range(14))


def test_the_silhouette_uses_a_small_sample(monkeypatch):
    calls = []
    real = similarity.silhouette_score
    monkeypatch.setattr(
        similarity, "silhouette_score", lambda *a, **k: (calls.append(k["sample_size"]), real(*a, **k))[1]
    )
    similarity.find_groups(blobs([300, 300, 300])[0])
    assert calls and set(calls) == {similarity.SILHOUETTE_SAMPLE} and similarity.SILHOUETTE_SAMPLE < 900


def test_tiny_or_identical_sets_are_one_group():
    assert similarity.find_groups(np.ones((3, 4))).tolist() == [0, 0, 0]
    assert similarity.find_groups(np.ones((10, 4))).tolist() == [0] * 10


def test_points_are_scaled_to_the_unit_square_with_the_method_by_size():
    vectors, _ = blobs([6, 6])
    points, method = similarity.project_points(vectors)
    assert method == "tsne" and points.shape == (12, 2)
    assert points.min() >= 0 and points.max() <= 1 and np.isclose(points.max(axis=0), 1).all()
    assert similarity.project_points(vectors[:3])[1] == "pca"
    points, method = similarity.project_points(vectors[:1])
    assert method == "none" and points.tolist() == [[0.5, 0.5]]


def test_pca_of_one_dimension_gets_a_flat_second_axis():
    points, method = similarity.project_points(np.array([[0.0], [1.0], [3.0]]))
    assert method == "pca" and points.shape == (3, 2) and points[:, 1].tolist() == [0, 0, 0]


def test_build_map_names_the_typical_image_of_every_group():
    vectors, truth = blobs([5, 4])
    ids = [f"i{k}" for k in range(len(vectors))]
    result = similarity.build_map(ids, vectors)
    assert [g["size"] for g in result["groups"]] == [5, 4]
    assert result["groups"][0]["typical"] in ids[:5] and result["groups"][1]["typical"] in ids[5:]
    assert result["points"]["ids"] == ids and len(result["points"]["xy"]) == 9
    assert result["points"]["group"] == [0] * 5 + [1] * 4


def test_store_keeps_the_state_and_the_vectors(tmp_path):
    store = similarity.SimilarityStore(tmp_path)
    assert store.read() == {} and store.load_vectors() is None
    store.update(status="queued")
    assert store.update(done=2) == {"status": "queued", "done": 2}
    store.save_vectors(["a", "b"], np.eye(2), "resnet18")
    ids, vectors, backbone = store.load_vectors()
    assert ids == ["a", "b"] and vectors.dtype == np.float32 and backbone == "resnet18"
    store.clear()
    assert not store.state_path.exists() and not store.vectors_path.exists()


def test_a_map_is_outdated_when_the_active_images_change():
    state = {"points": {"ids": ["a", "b"]}, "unreadable": ["c"]}
    assert not similarity.is_outdated(state, {"a", "b", "c"})  # an unreadable image is not missing
    assert similarity.is_outdated(state, {"a", "b", "c", "d"})
    assert similarity.is_outdated(state, {"a"})
    assert not similarity.is_outdated({}, {"a"})


def test_a_map_is_outdated_when_the_network_changes():
    state = {"points": {"ids": ["a", "b"]}, "backbone": "resnet18"}
    assert not similarity.is_outdated(state, {"a", "b"}, "resnet18")
    assert similarity.is_outdated(state, {"a", "b"}, "dinov2")


def test_the_map_key_ignores_the_order_and_follows_the_network_and_images():
    key = similarity.map_key("resnet18", ["a", "b"])
    assert key == similarity.map_key("resnet18", ["b", "a"])
    assert key != similarity.map_key("dinov2", ["a", "b"])
    assert key != similarity.map_key("resnet18", ["a", "b", "c"])


def test_the_instant_layout_is_scaled_and_kept_by_key():
    vectors, _ = blobs([12, 8, 5])
    points = similarity.instant_layout("k1", vectors)
    assert points.shape == (25, 2) and points.min() >= 0 and points.max() <= 1
    again = similarity.instant_layout("k1", vectors[:3])  # same key: the remembered answer
    assert again is points


def test_the_provisional_map_covers_the_embedded_active_images(tmp_path):
    store = similarity.SimilarityStore(tmp_path)
    assert similarity.provisional_map(store, {"a", "b"}) is None
    vectors, _ = blobs([4, 4])
    ids = [f"i{k}" for k in range(8)]
    store.save_vectors(ids, vectors, "resnet18")
    found = similarity.provisional_map(store, set(ids[:6]) | {"new"})
    assert found["provisional"] is True and found["fresh"] is False and found["method"] == "pca"
    assert found["points"]["ids"] == ids[:6] and found["groups"] == []
    assert found["points"]["group"] == [-1] * 6  # no clusters on a provisional map (#1535)
    assert similarity.provisional_map(store, {"i0"}) is None


def saved_map():
    ids = ["a", "b", "c", "d"]
    return {
        "backbone": "resnet18",
        "points_version": "v1",
        "groups": [{"group": 0, "size": 2, "typical": "a"}, {"group": 1, "size": 2, "typical": "c"}],
        "points": {"ids": ids, "xy": [[0.1, 0.1], [0.2, 0.2], [0.9, 0.9], [0.8, 0.1]], "group": [0, 0, 1, 1]},
    }


def test_a_map_outdated_only_by_removed_images_is_kept_without_them(tmp_path):
    """#1535: clusters, colors and outlines stay valid, so the map is shown without the excluded image."""
    found = similarity.without_removed(saved_map(), {"a", "c", "d"})
    assert found["points"]["ids"] == ["a", "c", "d"] and found["points"]["group"] == [0, 1, 1]
    assert found["points"]["xy"][0] == [0.1, 0.1]  # the same coordinates
    assert [g["size"] for g in found["groups"]] == [1, 2]
    assert found["points_version"] != "v1"  # the points changed: the interface reads them again
    assert similarity.without_removed(saved_map(), {"a", "b", "c", "d", "new"}) is None  # an image was added
    assert similarity.without_removed(saved_map(), {"a", "b"}, "dinov2") is None  # another network
    assert similarity.without_removed(saved_map(), {"zzz"}) is None


def test_cluster_auto_is_find_groups_with_the_atypical_images_marked():
    vectors, _ = blobs([12, 8, 5])
    expected = similarity.auto_groups(vectors).tolist()
    assert similarity.cluster(vectors).tolist() == expected
    assert similarity.cluster(vectors, "auto", 7).tolist() == expected


def test_cluster_kmeans_gives_the_asked_number_largest_first():
    vectors, truth = blobs([40, 30, 20, 10])
    labels = similarity.cluster(vectors, "kmeans", groups=4)
    kept = labels != similarity.NOISE  # clean blobs: no image is atypical (#1739)
    assert kept.all() and sorted(set(labels.tolist())) == [0, 1, 2, 3]
    sizes = [int((labels == g).sum()) for g in range(4)]
    assert sizes == [40, 30, 20, 10]
    assert len(set(labels[(truth == 1) & kept].tolist())) == 1
    assert len(set(similarity.cluster(vectors, "kmeans", groups=2).tolist()) - {similarity.NOISE}) == 2


def test_cluster_hdbscan_finds_blobs_and_marks_an_outlier_as_noise():
    vectors, truth = blobs([12, 9])
    outlier = np.full((1, vectors.shape[1]), 50.0)
    labels = similarity.cluster(np.vstack([vectors, outlier]), "hdbscan", min_size=4)
    assert labels[-1] == similarity.NOISE
    assert sorted(set(labels[:-1].tolist())) == [0, 1]
    assert len(set(labels[:12].tolist())) == 1 and labels[0] == 0  # the largest blob is group 0


def test_cluster_hdbscan_with_nothing_dense_is_all_noise():
    vectors = np.random.default_rng(3).normal(size=(10, 16)) * np.arange(1, 11)[:, None] ** 2
    labels = similarity.cluster(vectors, "hdbscan", min_size=9)
    assert set(labels.tolist()) <= {similarity.NOISE, 0}


@pytest.mark.parametrize(
    ("method", "groups", "min_size"),
    [("dbscan", 3, 5), ("kmeans", 1, 5), ("kmeans", similarity.MAX_CHOSEN_GROUPS + 1, 5), ("hdbscan", 0, 1)],
)
def test_cluster_refuses_a_method_or_number_out_of_range(method, groups, min_size):
    vectors, _ = blobs([12, 8])
    with pytest.raises(ValueError):
        similarity.cluster(vectors, method, groups, min_size)


def test_cluster_with_fewer_than_four_images_is_one_group():
    assert similarity.cluster(np.eye(3), "kmeans", groups=2).tolist() == [0, 0, 0]
    assert similarity.cluster(np.eye(3), "hdbscan").tolist() == [0, 0, 0]
    assert similarity.cluster(np.ones((10, 4)), "hdbscan").tolist() == [0] * 10


def test_typical_images_ignores_the_noise():
    vectors, _ = blobs([5, 4])
    ids = [f"i{k}" for k in range(len(vectors))]
    labels = np.array([0] * 5 + [1] * 3 + [similarity.NOISE])
    groups = similarity.typical_images(ids, vectors, labels)
    assert [(g["group"], g["size"]) for g in groups] == [(0, 5), (1, 3)]
    assert all(g["typical"] != "i8" for g in groups)


def test_near_pairs_finds_almost_equal_embeddings_once():
    rng = np.random.default_rng(1)
    base = rng.normal(size=(4, 32))
    vectors = np.vstack([base, base[0] + 1e-3 * rng.normal(size=32), base[1] * 3.0])  # a copy, a rescaled one
    ids = ["a", "b", "c", "d", "a2", "b3"]
    pairs = similarity.near_pairs(ids, vectors)
    assert {(p[0], p[1]) for p in pairs} == {("a", "a2"), ("b", "b3")}
    assert all(0 <= p[2] <= similarity.PAIR_LIMIT for p in pairs)
    assert pairs == sorted(pairs, key=lambda p: p[2])


def test_near_pairs_respects_the_limit_and_small_sets():
    vectors = np.array([[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]])
    assert similarity.near_pairs(["x"], vectors[:1]) == []
    assert similarity.near_pairs(["x", "y", "z"], vectors, limit=0.0) == []
    close = similarity.near_pairs(["x", "y", "z"], vectors, limit=0.1)
    assert [p[:2] for p in close] == [["x", "y"]]


def test_near_pairs_in_blocks_gives_the_same_pairs(monkeypatch):
    rng = np.random.default_rng(2)
    base = rng.normal(size=(10, 8))
    vectors = np.vstack([base, base + 1e-4])
    ids = [f"i{n}" for n in range(20)]
    whole = similarity.near_pairs(ids, vectors)
    monkeypatch.setattr(similarity, "PAIR_BLOCK", 20)  # one row at a time
    assert similarity.near_pairs(ids, vectors) == whole
    assert len(whole) == 10


def test_build_map_keeps_the_near_pairs():
    rng = np.random.default_rng(3)
    base = rng.normal(size=(6, 16))
    vectors = np.vstack([base, base[:1]])
    result = similarity.build_map([f"i{n}" for n in range(7)], vectors)
    assert [p[:2] for p in result["near_pairs"]] == [["i0", "i6"]]


def test_similar_to_gives_the_nearest_images_first():
    vectors = np.array([[1.0, 0.0], [0.0, 1.0], [0.9, 0.1], [0.7, 0.7]])
    near = similarity.similar_to(["a", "b", "c", "d"], vectors, "a", 2)
    assert [i for i, _ in near] == ["c", "d"]
    assert 0 <= near[0][1] < near[1][1]
    assert len(similarity.similar_to(["a", "b", "c", "d"], vectors, "a", 50)) == 3  # never itself
    with pytest.raises(KeyError):
        similarity.similar_to(["a"], vectors[:1], "zzz", 3)


def test_near_pairs_apart_pairs_only_rows_of_different_labels():
    ids = ["a", "b", "c", "d"]
    vectors = np.array([[1, 0], [1, 0.001], [1, 0.002], [0, 1]], dtype=np.float32)
    assert {tuple(p[:2]) for p in similarity.near_pairs(ids, vectors, 0.01)} == {
        ("a", "b"),
        ("b", "c"),
        ("a", "c"),
    }
    apart = similarity.near_pairs(ids, vectors, 0.01, apart=["train", "train", "val", "val"])
    assert {tuple(p[:2]) for p in apart} == {("b", "c"), ("a", "c")}
    assert similarity.near_pairs(ids, vectors, 0.01, apart=["x"] * 4) == []


def test_embeddings_of_another_model_than_the_map_are_not_used(tmp_path):
    store = similarity.SimilarityStore(tmp_path)
    assert store.load_map_vectors() is None
    store.save_vectors(["a", "b"], np.eye(2), "dinov2_small")
    assert store.load_map_vectors()[2] == "dinov2_small"  # no map yet: nothing to disagree with
    store.update(status="done", backbone="dinov2_small")
    assert store.load_map_vectors()[2] == "dinov2_small"
    store.update(backbone="mobilenet_v3_small")  # the map shown was made by another model
    assert store.load_map_vectors() is None and store.load_vectors() is not None


def _save_noting_reader(store, seen, real, handle, **arrays):
    """``np.savez_compressed`` that notes what a reader gets while the file is written."""
    seen.append(store.load_vectors()[2])  # a reader meanwhile still gets the whole old file
    real(handle, **arrays)


def test_the_vectors_are_moved_into_place_whole(tmp_path, monkeypatch):
    store = similarity.SimilarityStore(tmp_path)
    store.save_vectors(["a"], np.eye(1), "old")
    seen: list = []
    monkeypatch.setattr(
        similarity.np, "savez_compressed", partial(_save_noting_reader, store, seen, np.savez_compressed)
    )
    store.save_vectors(["a", "b"], np.eye(2), "new")
    assert seen == ["old"] and store.load_vectors()[2] == "new"
    assert [p.name for p in tmp_path.iterdir() if p.name.endswith(".tmp")] == []


def _blobs_with_outliers():
    vectors, _ = blobs([30, 27])
    far = np.zeros((3, 16))
    far[0, 5], far[1, 9], far[2, 13] = 40.0, -40.0, 40.0
    return np.vstack([vectors, far])  # the last three rows are far from everything


@pytest.mark.parametrize(("method", "groups"), [("auto", 0), ("kmeans", 2)])
def test_auto_and_kmeans_mark_the_sparsest_images_as_atypical(method, groups):
    vectors = _blobs_with_outliers()
    labels = similarity.cluster(vectors, method, groups)
    assert labels[-3:].tolist() == [similarity.NOISE] * 3
    assert int((labels == similarity.NOISE).sum()) == 3  # the density decides, not a fixed share (#1739)
    assert set(labels[:-3].tolist()) >= {0}
    assert method == "kmeans" or sorted(set(labels[:-3].tolist())) == [0, 1]


def test_clean_data_has_no_atypical_images():
    vectors, _ = blobs([60, 60, 60])
    assert similarity.NOISE not in similarity.cluster(vectors, "auto").tolist()
    assert similarity.NOISE not in similarity.cluster(vectors, "kmeans", 3).tolist()


def test_atypical_images_never_pass_the_largest_share():
    vectors, _ = blobs([40])
    far = np.zeros((10, 16))
    far[np.arange(10), np.arange(10) + 2] = np.linspace(30.0, 60.0, 10)
    everything = np.vstack([vectors, far])
    labels = similarity.mark_outliers(everything, similarity.find_groups(everything))
    assert int((labels == similarity.NOISE).sum()) == int(50 * similarity.OUTLIER_MAX_SHARE)
    assert labels[-5:].tolist() == [similarity.NOISE] * 5  # the farthest go first


def test_few_images_have_no_atypical_ones():
    vectors, _ = blobs([6, 5])
    assert similarity.NOISE not in similarity.cluster(vectors, "auto").tolist()


def test_the_map_keeps_the_atypical_images_out_of_the_groups():
    vectors = _blobs_with_outliers()
    result = similarity.build_map([str(i) for i in range(len(vectors))], vectors)
    assert result["points"]["group"][-3:] == [similarity.NOISE] * 3
    assert sum(g["size"] for g in result["groups"]) == len(vectors) - 3


def _load_at_the_same_time(self, real, both_read):
    """``load_vectors`` that waits for the other deletion to read too, as the old code allowed."""
    found = real(self)
    try:
        both_read.wait()  # the old code read outside the lock: both deletions read the same file
    except threading.BrokenBarrierError:
        pass  # the second deletion waits for the lock: it reads after the first one wrote
    return found


def test_two_deletions_at_once_both_leave_the_saved_embeddings(tmp_path, monkeypatch):
    store = similarity.SimilarityStore(tmp_path)
    store.save_vectors(["a", "b", "c"], np.eye(3), "net")
    both_read = threading.Barrier(2, timeout=1)
    slow_load = partialmethod(_load_at_the_same_time, similarity.SimilarityStore.load_vectors, both_read)
    monkeypatch.setattr(similarity.SimilarityStore, "load_vectors", slow_load)
    threads = [
        threading.Thread(target=similarity.SimilarityStore(tmp_path).drop_images, args=([i],)) for i in "ab"
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    monkeypatch.undo()
    assert store.load_vectors()[0] == ["c"]
    assert [p.name for p in tmp_path.iterdir() if p.name.endswith(".tmp")] == []


def test_identical_embeddings_make_no_other_image_atypical():
    rng = np.random.default_rng(0)
    copies = np.tile(rng.normal(size=16), (30, 1))  # one image copied many times: their spread is 0
    vectors = np.vstack([copies, rng.normal(size=(10, 16))])
    assert similarity.NOISE not in similarity.cluster(vectors, "kmeans", 3).tolist()
    assert similarity.NOISE not in similarity.cluster(vectors, "auto").tolist()[:30]  # copies stay grouped


def test_similar_to_keeps_only_the_nearest_without_sorting_everything():
    rng = np.random.default_rng(1)
    vectors = rng.normal(size=(500, 8))
    ids = [f"i{n}" for n in range(500)]
    near = similarity.similar_to(ids, vectors, "i0", 10)
    unit = vectors / np.linalg.norm(vectors, axis=1, keepdims=True)
    expected = [ids[n] for n in np.argsort(1 - unit[1:] @ unit[0]) + 1][:10]
    assert [i for i, _ in near] == expected
    assert [d for _, d in near] == sorted(d for _, d in near)
    assert similarity.similar_to(ids, vectors, "i0", 0) == []


def test_the_saved_vectors_are_read_once_while_the_file_stays_and_cannot_be_written(tmp_path, monkeypatch):
    """#1743: every reader shares one read of the embeddings file until it changes."""
    store = similarity.SimilarityStore(tmp_path)
    store.save_vectors(["a", "b"], np.eye(2), "resnet18")
    old = 1_000_000_000_000_000_000
    os.utime(store.vectors_path, ns=(old, old))
    loads = []
    real = similarity.np.load
    monkeypatch.setattr(similarity.np, "load", lambda *a, **k: loads.append(1) or real(*a, **k))
    first, again = store.load_vectors(), store.load_vectors()
    assert first is again and len(loads) == 1
    with pytest.raises(ValueError):
        first[1][0, 0] = 5.0
    store.save_vectors(["a"], np.eye(2)[:1], "resnet18")
    assert store.load_vectors()[0] == ["a"]


def test_map_groups_read_the_group_of_each_image(tmp_path):
    state = {"points": {"ids": ["a", "b", "c"], "group": [0, 1, -1]}}
    (tmp_path / similarity.STATE_FILE).write_text(json.dumps(state), encoding="utf-8")
    assert similarity.map_groups(tmp_path) == {"a": 0, "b": 1, "c": -1}


def test_map_groups_are_empty_without_a_map_or_with_lists_that_do_not_match(tmp_path):
    assert similarity.map_groups(tmp_path) == {}
    state = {"points": {"ids": ["a", "b"], "group": [0]}}
    (tmp_path / similarity.STATE_FILE).write_text(json.dumps(state), encoding="utf-8")
    assert similarity.map_groups(tmp_path) == {}


def test_the_automatic_grouping_tries_at_most_one_group_per_four_images():
    vectors = np.random.default_rng(1).normal(size=(40, 16))  # all different: the silhouette rises with k
    assert len(set(similarity.find_groups(vectors).tolist())) <= 40 // similarity.MIN_IMAGES_PER_GROUP


def test_the_automatic_grouping_sends_groups_under_three_images_to_the_atypical_ones():
    vectors, _ = blobs([20, 15, 2])
    labels = similarity.auto_groups(vectors)
    assert sorted(set(labels.tolist())) == [similarity.NOISE, 0, 1]
    assert labels[-2:].tolist() == [similarity.NOISE] * 2


def test_the_chosen_number_of_groups_keeps_small_groups():
    vectors, _ = blobs([20, 15, 2])
    labels = similarity.cluster(vectors, "kmeans", groups=3)
    assert sorted(int((labels == g).sum()) for g in set(labels.tolist())) == [2, 15, 20]


def test_a_handful_of_images_keeps_its_groups():
    vectors, _ = blobs([2, 2])
    assert similarity.NOISE not in similarity.auto_groups(vectors).tolist()
