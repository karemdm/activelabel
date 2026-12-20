import numpy as np

from activelabel.curation.similarity import class_pairs

# Three classes on a plane: "cat" and "lynx" overlap (one lynx sits among the cats), "car" is far away.
IDS = ["c1", "c2", "c3", "l1", "l2", "l3", "v1", "v2"]
VECTORS = np.array(
    [
        [1.0, 0.00, 0.0],
        [1.0, 0.05, 0.0],
        [1.0, 0.10, 0.0],
        [1.0, 0.02, 0.0],  # a lynx among the cats
        [1.0, 0.40, 0.0],
        [1.0, 0.45, 0.0],
        [0.0, 0.00, 1.0],
        [0.0, 0.05, 1.0],
    ]
)
LABELS = {
    "c1": ["cat"],
    "c2": ["cat"],
    "c3": ["cat"],
    "l1": ["lynx"],
    "l2": ["lynx"],
    "l3": ["lynx"],
    "v1": ["car"],
    "v2": ["car"],
}


def test_the_pair_that_mixes_its_neighbours_comes_first():
    found = class_pairs.confusable_pairs(IDS, VECTORS, LABELS)
    assert found["images"] == 8 and found["classes"] == 3
    first = found["pairs"][0]
    assert (first["a"], first["b"]) == ("cat", "lynx")
    # l1's nearest image is a cat; c1's and c2's nearest image is l1 (closer to them than the other cats)
    assert first["count_ba"] == 1 and first["share_ba"] == round(1 / 3, 4)
    assert first["count_ab"] == 2 and first["share_ab"] == round(2 / 3, 4)
    assert first["share"] == round(3 / 6, 4)
    assert first["centroid"] > 0.9
    far = [p for p in found["pairs"] if "car" in (p["a"], p["b"])]
    assert all(p["share"] == 0 for p in far) and all(p["centroid"] < first["centroid"] for p in far)


def test_the_border_is_the_images_whose_nearest_is_in_the_other_class_most_similar_first():
    """#1740: not the whole of a small class, only the images a nearest-neighbour rule would get wrong."""
    found = class_pairs.confusable_pairs(IDS, VECTORS, LABELS)
    first = found["pairs"][0]
    assert set(first["border"][:2]) == {"c1", "l1"}  # the closest cat and lynx to each other
    assert set(first["border"]) == {"c1", "c2", "l1"}  # c3, l2 and l3 have their nearest in their own class
    assert [(p["a"], p["b"]) for p in found["pairs"]] == [("cat", "lynx")]  # no image mixes up the cars


def test_only_images_with_exactly_one_class_are_compared():
    labels = {**LABELS, "c1": ["cat", "lynx"], "v2": []}
    found = class_pairs.confusable_pairs(IDS, VECTORS, labels)
    assert found["images"] == 6
    assert all("c1" not in p["border"] and "v2" not in p["border"] for p in found["pairs"])


def test_no_pairs_below_two_classes_and_the_limit_keeps_the_most_confused():
    one = class_pairs.confusable_pairs(IDS, VECTORS, {k: ["cat"] for k in IDS})
    assert one == {"images": 8, "classes": 1, "pairs": []}
    assert class_pairs.confusable_pairs(IDS, VECTORS, {})["pairs"] == []
    kept = class_pairs.confusable_pairs(IDS, VECTORS, LABELS, limit=1)["pairs"]
    assert [(p["a"], p["b"]) for p in kept] == [("cat", "lynx")]


def test_the_search_works_a_block_at_a_time(monkeypatch):
    whole = class_pairs.confusable_pairs(IDS, VECTORS, LABELS)
    monkeypatch.setattr(class_pairs, "BLOCK", 10)  # one row per block
    assert class_pairs.confusable_pairs(IDS, VECTORS, LABELS) == whole


def test_random_embeddings_give_consistent_numbers():
    rng = np.random.default_rng(0)
    vectors = rng.normal(size=(60, 16))
    ids = [f"i{k}" for k in range(60)]
    labels = {image_id: [f"k{k % 4}"] for k, image_id in enumerate(ids)}
    found = class_pairs.confusable_pairs(ids, vectors, labels, limit=100)
    assert 0 < len(found["pairs"]) <= 6
    for pair in found["pairs"]:
        assert 0 < pair["share"] and 0 <= pair["share_ab"] <= 1 and 0 <= pair["share_ba"] <= 1
        assert -1 <= pair["centroid"] <= 1 and pair["size_a"] == pair["size_b"] == 15
        assert len(pair["border"]) == pair["count_ab"] + pair["count_ba"]
    shares = [p["share"] for p in found["pairs"]]
    assert shares == sorted(shares, reverse=True)
    # each image's nearest neighbour is of one class: the pairs plus the same class count every image
    found_n = class_pairs.neighbours(vectors.astype(np.float32), [labels[i][0] for i in ids])
    same = int(np.sum(found_n.labels[found_n.nearest] == found_n.labels))
    assert same + sum(p["count_ab"] + p["count_ba"] for p in found["pairs"]) == 60


def test_centroid_similarity_of_a_zero_mean_is_zero():
    vectors = np.array([[1.0, 0.0], [-1.0, 0.0], [0.0, 1.0]])
    assert class_pairs.centroid_similarity(vectors, np.array([0, 0, 1]), 0, 1) == 0.0


def test_the_neighbours_match_a_direct_search_with_mixed_classes_and_a_lone_image(monkeypatch):
    """#1743: the columns grouped by class give the same nearest images, a block of rows at a time."""
    monkeypatch.setattr(class_pairs, "BLOCK", 50)  # several blocks
    rng = np.random.default_rng(3)
    vectors = rng.normal(size=(23, 5)).astype(np.float32)
    names = [["b", "a", "c"][k % 3] for k in range(22)] + ["d"]  # the classes interleaved; d has one image
    found = class_pairs.neighbours(vectors, names)
    unit = vectors / np.linalg.norm(vectors, axis=1, keepdims=True)
    distances = np.clip(1.0 - unit @ unit.T, 0.0, 2.0)
    np.fill_diagonal(distances, np.inf)
    assert found.classes == ["a", "b", "c", "d"]
    assert (found.nearest == np.argmin(distances, axis=1)).all()
    for k, name in enumerate(found.classes):
        columns = np.array([n == name for n in names])
        assert np.allclose(found.to_class[:, k], distances[:, columns].min(axis=1))
    assert np.isinf(found.to_class[22, 3])  # no other image of its class
