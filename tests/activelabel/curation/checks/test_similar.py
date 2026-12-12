from activelabel.curation.checks.issues import Thresholds, _save_duplicate_of
from activelabel.curation.checks.similar import similar_groups
from activelabel.curation.similarity.index import SimilarityStore

PAIRS = [
    ["a", "b", 0.01],  # a copy: below embedding_distance, not in the band
    ["a", "c", 0.05],
    ["c", "d", 0.08],
    ["x", "y", 0.06],
    ["x", "z", 0.07],
    ["p", "q", 0.09],
]
ACTIVE = set("abcdxyzpqw")


def test_similar_groups_chain_pairs_above_the_duplicate_distance(tmp_path):
    SimilarityStore(tmp_path).update(near_pairs=PAIRS)
    found = similar_groups(tmp_path, Thresholds(), ACTIVE)
    assert found == {"groups": [["a", "c", "d"], ["x", "y", "z"], ["p", "q"]], "skipped": 0}


def test_similar_groups_skip_big_chains_and_inactive_images(tmp_path):
    SimilarityStore(tmp_path).update(near_pairs=PAIRS)
    found = similar_groups(tmp_path, Thresholds(), ACTIVE - {"q"}, max_size=2)
    assert found == {"groups": [], "skipped": 2}


def test_similar_groups_ignore_images_of_the_same_duplicate_group(tmp_path):
    SimilarityStore(tmp_path).update(near_pairs=[["x", "y", 0.05]])
    _save_duplicate_of(tmp_path, {"y": "x"})
    assert similar_groups(tmp_path, Thresholds(), {"x", "y"})["groups"] == []


def test_similar_groups_are_empty_without_a_map(tmp_path):
    assert similar_groups(tmp_path, Thresholds(), ACTIVE) == {"groups": [], "skipped": 0}


def test_similar_groups_band_starts_at_the_embedding_distance(tmp_path):
    SimilarityStore(tmp_path).update(near_pairs=[["a", "b", 0.03]])
    assert similar_groups(tmp_path, Thresholds(embedding_distance=0.05), {"a", "b"})["groups"] == []
    assert similar_groups(tmp_path, Thresholds(embedding_distance=0.02), {"a", "b"})["groups"] == [["a", "b"]]
