import numpy as np

from activelabel.curation.checks.similar import cutoffs, group_images, neighbourhood, similar_groups
from activelabel.images.curation_record import save_duplicate_of
from activelabel.images.similarity_index import SimilarityStore


def _angle(degrees):
    """A 2-D unit vector at this angle: the cosine distance of two of them is 1 - cos(difference)."""
    rad = np.radians(degrees)
    return [np.cos(rad), np.sin(rad)]


# a chain a-b-c-d, each 8 degrees from the next (distance about 0.01), and a far pair x-y
ANGLES = {"a": 0, "b": 8, "c": 16, "d": 24, "x": 90, "y": 92, "w": 180}


def _hood(names=ANGLES):
    ids = list(names)
    return neighbourhood(ids, np.array([_angle(names[i]) for i in ids]), "m")


def _save(tmp_path, names=ANGLES):
    ids = list(names)
    store = SimilarityStore(tmp_path)
    store.save_vectors(ids, np.array([_angle(names[i]) for i in ids]), "m")
    store.update(backbone="m")


def test_neighbourhood_lists_the_nearest_first():
    hood = _hood()
    row = hood.ids.index("b")
    assert [hood.ids[c] for c in hood.near[row][:2]] in (["a", "c"], ["c", "a"])
    assert hood.distance[row][0] <= hood.distance[row][1] <= hood.distance[row][-1]
    assert neighbourhood(["a"], np.array([[1.0, 0.0]]), "m").near.shape == (1, 0)


def test_groups_join_chains_of_pairs():
    """A near B and B near C: the three are one group, even though A and C are not near each other."""
    hood = _hood()
    cutoff = 1 - np.cos(np.radians(9))  # one step of the chain, not two
    groups, skipped = group_images(hood, cutoff, {})
    together = [set(g["ids"]) for g in groups]
    assert {"a", "b", "c", "d"} in together and {"x", "y"} in together
    assert skipped == 0 and all(g["distance"] <= cutoff + 1e-4 for g in groups)
    assert groups[0]["ids"] == ["a", "b", "c", "d"]  # the biggest first


def test_groups_over_the_limit_are_only_counted():
    names = {f"i{n:02d}": n for n in range(6)} | {"x": 90, "y": 92}
    hood = _hood(names)
    cutoff = 1 - np.cos(np.radians(2.5))
    groups, skipped = group_images(hood, cutoff, {}, max_size=5)
    assert [g["ids"] for g in groups] == [["x", "y"]] and skipped == 1
    assert group_images(hood, cutoff, {}, max_size=6)[1] == 0


def test_similar_groups_count_the_skipped_ones(tmp_path):
    _save(tmp_path, {f"i{n:02d}": n for n in range(60)} | {"x": 150, "y": 152})
    found = similar_groups(tmp_path, 0.0, {f"i{n:02d}" for n in range(60)} | {"x", "y"}, distance=0.01)
    assert found["skipped"] == 1 and [g["ids"] for g in found["groups"]] == [["x", "y"]]


def test_groups_need_two_different_duplicate_groups():
    hood = _hood({"x": 90, "y": 92, "w": 180})
    assert group_images(hood, 0.01, {"y": "x"}) == ([], 0)
    assert [g["ids"] for g in group_images(hood, 0.01, {})[0]] == [["x", "y"]]


def test_cutoffs_open_clear_of_the_near_duplicate_limit():
    """ "Parecidas" opened at the near-duplicate limit (0.02) and showed 0 groups (#3983)."""
    tight = _hood({k: v / 10 for k, v in ANGLES.items()})
    wide = _hood()
    for hood in (tight, wide):
        offered = cutoffs(hood, 0.02)
        assert offered["default"] == 0.1 and offered["min"] <= offered["default"] <= offered["max"]
    spread = _hood({"a": 0, "b": 40, "c": 80, "d": 120})
    assert cutoffs(spread, 0.02)["max"] > 0.2  # the range still follows the spread of the map
    assert cutoffs(wide, 0.3)["default"] == 0.6  # twice a large near-duplicate limit
    every_neighbor_is_a_copy = cutoffs(wide, 5.0)
    assert every_neighbor_is_a_copy == {"default": 10.0, "min": 5.0, "max": 10.0}


def test_similar_groups_open_with_groups_at_the_default_cut_off(tmp_path):
    _save(tmp_path, {"x": 90, "y": 100, "z": 110, "w": 180})
    found = similar_groups(tmp_path, 0.02, {"x", "y", "z", "w"})
    assert found["distance"] == 0.1 and found["total"] == 1 and found["images"] == 3


def test_similar_groups_page_and_clamp_the_cut_off(tmp_path):
    _save(tmp_path)
    found = similar_groups(tmp_path, 0.0, set(ANGLES), distance=10.0, limit=1)
    assert found["ready"] and found["model"] == "m"
    assert found["distance"] == found["max"]
    assert len(found["groups"]) == 1 and found["total"] >= 1
    every = similar_groups(tmp_path, 0.0, set(ANGLES), 10.0, 0, 50)["groups"]
    assert found["images"] == sum(len(g["ids"]) for g in every)


def test_similar_groups_leave_out_inactive_images(tmp_path):
    _save(tmp_path)
    found = similar_groups(tmp_path, 0.0, {"x", "y"}, distance=0.01)
    assert [g["ids"] for g in found["groups"]] in ([["x", "y"]], [["y", "x"]])


def test_similar_groups_skip_copies(tmp_path):
    _save(tmp_path, {"x": 90, "y": 92})
    save_duplicate_of(tmp_path, {"y": "x"})
    assert similar_groups(tmp_path, 0.0, {"x", "y"}, distance=0.01)["groups"] == []


def test_similar_groups_are_not_ready_without_a_map(tmp_path):
    assert similar_groups(tmp_path, 0.02, set(ANGLES)) == {
        "ready": False,
        "groups": [],
        "total": 0,
        "images": 0,
        "near": 0.02,
        "offset": 0,
    }
