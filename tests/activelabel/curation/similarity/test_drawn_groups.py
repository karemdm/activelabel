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


def test_a_group_keeps_its_images_and_gets_an_outline_on_a_new_map(tmp_path):
    store = GroupStore(tmp_path)
    made = store.create("Night", 9, SQUARE, POINTS, "v1")
    assert (made["ids"], made["size"], made["color_index"], made["status"]) == (["a", "b"], 2, 1, "ok")
    with pytest.raises(GroupNameTaken):
        store.create("night", 0, SQUARE, POINTS, "v1")  # unique without regard to case
    with pytest.raises(CodedError) as err:
        store.create("Empty", 0, [[0.8, 0.0], [0.85, 0.0], [0.85, 0.05]], POINTS, "v1")
    assert err.value.code == "group_outline_empty"
    groups = store.listed("v1", {"a", "b", "c", "d"}, POINTS)
    assert groups[0]["polygon"] == SQUARE  # the outline drawn, on the map it was drawn on
    moved = {"ids": ["a", "b", "c"], "xy": [[0.6, 0.6], [0.8, 0.6], [0.7, 0.9]]}
    groups = store.listed("v2", {"a", "b", "c", "d"}, moved)
    assert (groups[0]["status"], groups[0]["size"]) == ("ok", 2)
    assert len(groups[0]["polygon"]) == 4  # the images are two points: a small box around them
    assert store.ids_of(made["id"]) == {"a", "b"} and store.ids_of("nope") == set()


def test_rename_colour_redraw_and_delete(tmp_path):
    store = GroupStore(tmp_path)
    first = store.create("Night", 0, SQUARE, POINTS, "v1")
    other = store.create("Day", 1, SQUARE, POINTS, "v1")
    with pytest.raises(GroupNameTaken):
        store.change(other["id"], "v1", POINTS, name="NIGHT")
    renamed = store.change(first["id"], "v1", POINTS, name="Rain", color_index=3)
    assert (renamed["name"], renamed["color_index"]) == ("Rain", 3)
    whole = [[0, 0], [1, 0], [1, 1], [0, 1]]
    redrawn = store.change(first["id"], "v2", POINTS, polygon=whole)
    assert (redrawn["size"], redrawn["status"], redrawn["points_version"]) == (4, "ok", "v2")
    with pytest.raises(GroupNotFound):
        store.change("nope", "v3", POINTS, name="x")
    assert store.delete(other["id"]) and not store.delete(other["id"])


def test_images_that_left_the_project_are_dropped_on_reading_without_writing(tmp_path):
    store = GroupStore(tmp_path)
    store.create("Night", 0, SQUARE, POINTS, "v1")
    before = store.path.stat().st_mtime_ns
    groups = store.listed("v1", {"a"}, POINTS)
    assert (groups[0]["ids"], groups[0]["size"]) == (["a"], 1)
    assert store.path.stat().st_mtime_ns == before  # a reading writes nothing (#1743)
    assert store.ids_of(groups[0]["id"]) == {"a", "b"}


def test_deleted_images_are_forgotten_by_every_group(tmp_path):
    store = GroupStore(tmp_path)
    one = store.create("Night", 0, SQUARE, POINTS, "v1")
    two = store.create("Day", 1, SQUARE, POINTS, "v1")
    assert store.forget(["b", "zz"]) == 2
    assert store.ids_of(one["id"]) == store.ids_of(two["id"]) == {"a"}
    before = store.path.stat().st_mtime_ns
    assert store.forget(["zz"]) == 0
    assert store.path.stat().st_mtime_ns == before  # nothing left: nothing written


def test_the_limit_of_groups(tmp_path, monkeypatch):
    monkeypatch.setattr(drawn_groups, "MAX_GROUPS", 1)
    store = GroupStore(tmp_path)
    store.create("One", 0, SQUARE, POINTS, "v1")
    with pytest.raises(CodedError) as err:
        store.create("Two", 0, SQUARE, POINTS, "v1")
    assert err.value.code == "group_limit"


def test_a_group_made_from_ids_keeps_exactly_those_images(tmp_path):
    store = GroupStore(tmp_path)
    made = store.create("Pick", 0, [], POINTS, "v1", ["a", "c", "zzz"])
    assert (made["ids"], len(made["polygon"])) == (["a", "c"], 4)  # the hull of its two images, padded
    with pytest.raises(CodedError):
        store.create("None", 0, [], POINTS, "v1", ["zzz"])


def test_the_hull_is_the_outline_of_the_points():
    assert drawn_groups.hull([]) == []
    assert len(drawn_groups.hull([(0.5, 0.5)])) == 4
    corners = drawn_groups.hull([(0, 0), (1, 0), (1, 1), (0, 1), (0.5, 0.5)])
    assert sorted(map(tuple, corners)) == [(0, 0), (0, 1), (1, 0), (1, 1)]


def test_a_group_with_an_outline_and_no_ids_gets_them_once(tmp_path):
    store = GroupStore(tmp_path)
    store.save([drawn_groups.DrawnGroup("g1", "Old", 0, SQUARE, [], "v1")])
    groups = store.listed("v1", {"a", "b", "c", "d"}, POINTS)
    assert groups[0]["ids"] == ["a", "b"] and store.ids_of("g1") == {"a", "b"}
