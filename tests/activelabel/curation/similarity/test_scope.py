import json

from activelabel.curation.similarity import scope
from activelabel.curation.similarity.drawn_groups import DrawnGroup, GroupStore
from activelabel.images.similarity_index import STATE_FILE


def test_map_groups_read_the_group_of_each_image(tmp_path):
    state = {"points": {"ids": ["a", "b", "c"], "group": [0, 1, -1]}}
    (tmp_path / STATE_FILE).write_text(json.dumps(state), encoding="utf-8")
    assert scope.map_groups(tmp_path) == {"a": 0, "b": 1, "c": -1}


def test_map_groups_without_a_map_are_empty(tmp_path):
    assert scope.map_groups(tmp_path) == {}


def test_scope_ids_keep_the_group_and_the_task(tmp_path):
    state = {"points": {"ids": ["a", "b", "c"], "group": [0, 0, 1]}}
    (tmp_path / STATE_FILE).write_text(json.dumps(state), encoding="utf-8")
    ids = ["a", "b", "c", "d"]
    assert scope.scope_ids(tmp_path, ids, None, "") == ids
    assert scope.scope_ids(tmp_path, ids, 0, "") == ["a", "b"]
    assert scope.scope_ids(tmp_path, ids, 0, "", {"b", "c"}) == ["b"]


def test_scope_sizes_count_the_images_given_in_each_scope(tmp_path):
    state = {"points": {"ids": ["a", "b", "c", "d"], "group": [0, 0, 1, -1]}}
    (tmp_path / STATE_FILE).write_text(json.dumps(state), encoding="utf-8")
    GroupStore(tmp_path).save([DrawnGroup("g1", "Night", 0, [], ["a", "c", "x"], "v1")])
    assert scope.scope_sizes(tmp_path, ["a", "b", "c", "d", "e"]) == {
        "all": 5,
        "cluster:0": 2,
        "cluster:1": 1,
        "none": 1,
        "group:g1": 2,
    }
    # an image the caller leaves out (excluded, in another task...) is not counted anywhere
    assert scope.scope_sizes(tmp_path, ["a"]) == {
        "all": 1,
        "cluster:0": 1,
        "cluster:1": 0,
        "none": 0,
        "group:g1": 1,
    }


def test_scope_sizes_are_empty_without_a_map_and_without_groups(tmp_path):
    assert scope.scope_sizes(tmp_path, ["a", "b"]) == {}
