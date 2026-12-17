import json

from activelabel.curation.similarity import scope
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
