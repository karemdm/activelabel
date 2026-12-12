import pytest

from activelabel.core.errors import CodedError
from activelabel.curation.similarity import drawn_groups
from activelabel.curation.similarity.drawn_groups import GroupNameTaken, GroupNotFound, GroupStore

SQUARE = [[0.0, 0.0], [0.5, 0.0], [0.5, 0.5], [0.0, 0.5]]
POINTS = {"ids": ["a", "b", "c", "d"], "xy": [[0.1, 0.1], [0.4, 0.4], [0.9, 0.9], [0.6, 0.1]]}


def test_the_even_odd_rule_leaves_the_crossed_area_out():
    assert drawn_groups.inside(SQUARE, 0.2, 0.2) and not drawn_groups.inside(SQUARE, 0.7, 0.2)
    bow = [[0, 0], [1, 1], [1, 0], [0, 1]]  # crosses itself at the centre
    assert drawn_groups.inside(bow, 0.9, 0.5) and not drawn_groups.inside(bow, 0.5, 0.1)
    assert drawn_groups.ids_inside(SQUARE, POINTS) == ["a", "b"]


def test_names_and_outlines_are_checked():
    assert drawn_groups.clean_name("  Night  ") == "Night"
    for name, code in (("  ", "group_name_empty"), ("x" * 61, "group_name_long")):
        with pytest.raises(CodedError) as err:
            drawn_groups.clean_name(name)
        assert err.value.code == code
    with pytest.raises(CodedError) as err:
        drawn_groups.clean_outline([[0, 0], [1, 1]])
    assert err.value.code == "group_outline_small"


def test_a_group_keeps_its_images_and_is_outdated_on_a_new_map(tmp_path):
    store = GroupStore(tmp_path)
    made = store.create("Night", 9, SQUARE, POINTS, "v1")
    assert (made["ids"], made["size"], made["color_index"], made["status"]) == (["a", "b"], 2, 1, "ok")
    with pytest.raises(GroupNameTaken):
        store.create("night", 0, SQUARE, POINTS, "v1")  # unique without regard to case
    with pytest.raises(CodedError) as err:
        store.create("Empty", 0, [[0.8, 0.0], [0.85, 0.0], [0.85, 0.05]], POINTS, "v1")
    assert err.value.code == "group_outline_empty"
    groups, gone = store.listed("v2", {"a", "b", "c", "d"})
    assert gone == 0 and groups[0]["status"] == "outdated"
    assert store.ids_of(made["id"]) == {"a", "b"} and store.ids_of("nope") == set()


def test_rename_colour_redraw_keep_and_delete(tmp_path):
    store = GroupStore(tmp_path)
    first = store.create("Night", 0, SQUARE, POINTS, "v1")
    other = store.create("Day", 1, SQUARE, POINTS, "v1")
    with pytest.raises(GroupNameTaken):
        store.change(other["id"], "v1", name="NIGHT")
    renamed = store.change(first["id"], "v1", name="Rain", color_index=3)
    assert (renamed["name"], renamed["color_index"]) == ("Rain", 3)
    whole = [[0, 0], [1, 0], [1, 1], [0, 1]]
    redrawn = store.change(first["id"], "v2", polygon=whole, points=POINTS)
    assert (redrawn["size"], redrawn["status"], redrawn["points_version"]) == (4, "ok", "v2")
    kept = store.change(first["id"], "v3", status="ids_only")
    assert (kept["status"], kept["polygon"], kept["size"]) == ("ids_only", [], 4)
    assert store.keep_all("v3") == 1 and store.listed("v3", set("abcd"))[0][1]["status"] == "ids_only"
    assert store.keep_all("v3") == 0
    with pytest.raises(GroupNotFound):
        store.change("nope", "v3", name="x")
    assert store.delete(other["id"]) and not store.delete(other["id"])


def test_images_that_left_the_project_are_dropped_on_reading(tmp_path):
    store = GroupStore(tmp_path)
    store.create("Night", 0, SQUARE, POINTS, "v1")
    groups, gone = store.listed("v1", {"a"})
    assert (gone, groups[0]["ids"], groups[0]["size"]) == (1, ["a"], 1)
    assert store.listed("v1", {"a"})[1] == 0  # saved without them


def test_the_limit_of_groups(tmp_path, monkeypatch):
    monkeypatch.setattr(drawn_groups, "MAX_GROUPS", 1)
    store = GroupStore(tmp_path)
    store.create("One", 0, SQUARE, POINTS, "v1")
    with pytest.raises(CodedError) as err:
        store.create("Two", 0, SQUARE, POINTS, "v1")
    assert err.value.code == "group_limit"
