"""renames"""

from engine_cases import (
    apply,
    env,  # noqa: F401  (pytest fixtures)
    local,
    plan,
    set_local,
    set_remote,
)
from sync_fakes import box

from activelabel.annotations import links
from activelabel.sync import renames


def test_renamed_classes_found_by_their_id_in_the_tool(env):
    project = env.store.get(env.project.id)  # classes cat, dog
    assert renames.renamed_classes(project, {"1": "cat", "2": "dog"}, {"1": "kitten", "2": "dog"}) == [
        {"from": "cat", "to": "kitten"}
    ]
    assert renames.renamed_classes(project, {"1": "cat"}, {"1": "Cat"}) == []  # only the case changed
    assert renames.renamed_classes(project, {"1": "cat"}, {"1": "dog"}) == []  # two classes merged
    assert renames.renamed_classes(project, {"1": "bird"}, {"1": "owl"}) == []  # not a class here
    assert renames.renamed_classes(project, None, {"1": "kitten"}) == []  # no snapshot yet
    assert renames.renamed_classes(project, {"1": "cat"}, {}) == []  # deleted there


def test_a_class_renamed_in_the_tool_is_renamed_here_and_not_created_again(env):
    assert links.get_link(env.dir, "cvat")["classes"] == {"0": "cat"}
    env.remote.projects[env.rid]["classes"][0] = "kitten"
    for i in range(2):  # the tool shows the new name on the frames it has
        set_remote(env, f"img{i}.png", [box("kitten")])
    set_local(env, 2, [box("cat", 0.5, 0.5)])  # edited here meanwhile
    p = plan(env)
    assert p["renamed_classes"] == [{"from": "cat", "to": "kitten"}]
    result = apply(env, p["plan_id"])
    assert result["renamed_classes"] == [{"from": "cat", "to": "kitten"}]
    assert env.store.get(env.project.id).classes == ["kitten", "dog"]
    assert [lb.label for i in range(3) for lb in local(env, i)] == ["kitten"] * 3
    assert "cat" not in env.remote.projects[env.rid]["classes"]
    assert [lb.label for lb in env.remote.labels(env.rid, "img2.png")] == ["kitten"]
    assert list(env.dir.glob("annotations.*.rename.bak.json"))


def test_before_renames_gives_the_renamed_classes_their_old_name_back():
    labels = {"a": [box("Kitten"), box("dog")], "b": []}
    assert renames._before_renames(labels, []) is labels
    back = renames._before_renames(labels, [{"from": "cat", "to": "kitten"}])
    assert [lb.label for lb in back["a"]] == ["cat", "dog"]  # case-insensitive, the others untouched
    assert back["b"] == []
    assert [lb.label for lb in labels["a"]] == ["Kitten", "dog"]  # the input is not changed


def test_a_class_renamed_in_the_tool_is_neither_new_nor_edited_in_the_comparison(env):
    env.remote.projects[env.rid]["classes"][0] = "kitten"
    for i in range(3):
        set_remote(env, f"img{i}.png", [box("kitten")])
    p = plan(env)
    assert p["renamed_classes"] == [{"from": "cat", "to": "kitten"}]
    assert p["diff_pull"]["unknown_classes"] == []
    assert p["diff_pull"]["edited"] == 0
    assert p["diff_pull"]["images_changed"] == 0
    assert "kitten" not in p["diff_pull"]["per_class"]
