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


def test_groups_do_not_chain_pairs():
    hood = _hood()
    cutoff = 1 - np.cos(np.radians(9))  # one step of the chain, not two
    groups = group_images(hood, cutoff, {})
    assert all(len(g["ids"]) <= 3 for g in groups)  # a centre and its two neighbours at most
    together = [set(g["ids"]) for g in groups]
    assert not any({"a", "d"} <= g for g in together)  # the ends of the chain never meet
    assert {"x", "y"} in together
    assert all(g["distance"] <= cutoff + 1e-4 for g in groups)


def test_groups_need_two_different_duplicate_groups():
    hood = _hood({"x": 90, "y": 92, "w": 180})
    assert group_images(hood, 0.01, {"y": "x"}) == []
    assert [g["ids"] for g in group_images(hood, 0.01, {})] == [["x", "y"]]


def test_cutoffs_follow_the_spread_of_the_map():
    tight = _hood({k: v / 10 for k, v in ANGLES.items()})
    wide = _hood()
    assert cutoffs(tight, 0.0)["default"] < cutoffs(wide, 0.0)["default"]
    offered = cutoffs(wide, 0.0)
    assert offered["min"] <= offered["default"] <= offered["max"]
    assert cutoffs(wide, 5.0) == {"default": 5.0, "min": 5.0, "max": 5.0}  # every neighbour is a copy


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
