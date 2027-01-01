"""renames"""

from cvat_roundtrip_cases import apply as cvat_apply
from cvat_roundtrip_cases import first_push, make_env
from cvat_roundtrip_cases import plan as cvat_plan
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
from activelabel.sync.constants import PULL_ONLY, PUSH_ONLY
from activelabel.workspace.tasks_store import TaskStore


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
    assert renames.before_renames(labels, []) is labels
    back = renames.before_renames(labels, [{"from": "cat", "to": "kitten"}])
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


def test_a_planned_rename_holds_only_while_both_names_are_the_ones_compared():
    pull = {"old": "Lote 1", "new": "Lote 1 revisado", "direction": PULL_ONLY}
    assert renames.still_planned(pull, "Lote 1", "Lote 1 revisado")
    assert not renames.still_planned(pull, "Lote 1 final", "Lote 1 revisado")  # renamed again here
    assert not renames.still_planned(pull, "Lote 1", "Lote 1 v3")  # renamed again there
    push = {"old": "Lote 1", "new": "Lote 1 final", "direction": PUSH_ONLY}
    assert renames.still_planned(push, "Lote 1 final", "Lote 1")
    assert not renames.still_planned(push, "Lote 1 outro", "Lote 1")
    assert renames.still_planned(push, None, None)  # gone: the rename fails on its own


def test_a_planned_project_rename_holds_only_while_both_names_are_the_ones_compared():
    seen = "ActiveLabel 3 - Pets"
    push = {"old": seen, "new": "ActiveLabel 3 - Cats", "direction": PUSH_ONLY}
    assert renames.project_rename_holds(push, seen, 3, "Cats", seen)
    assert not renames.project_rename_holds(push, seen, 3, "Dogs", seen)  # renamed again here
    assert not renames.project_rename_holds(push, seen, 3, "Cats", "Other")  # renamed there meanwhile
    pull = {"old": "Pets", "new": "Cats", "direction": PULL_ONLY}
    assert renames.project_rename_holds(pull, "ActiveLabel 3 - Cats", 3, "Pets", "ActiveLabel 3 - Cats")
    assert not renames.project_rename_holds(pull, "ActiveLabel 3 - Cats", 3, "Dogs", "ActiveLabel 3 - Cats")


def test_a_task_renamed_here_after_the_comparison_keeps_its_new_name(tmp_path, monkeypatch):
    """#4323: the plan's rename from the tool does not overwrite a newer local name."""
    env = make_env(tmp_path, monkeypatch)
    first_push(env)
    env.server.tasks[env.tid].name = "T revisado"
    p = cvat_plan(env)
    assert [(r["old"], r["new"]) for r in p["tasks_rename"]] == [("T", "T revisado")]
    TaskStore(env.dir).rename(1, "T final")
    result = cvat_apply(env, p["plan_id"])
    assert TaskStore(env.dir).get(1).name == "T final"
    assert result["tasks_renamed"] == 0 and any("renamed again" in w for w in result["warnings"])
    again = cvat_plan(env)  # the names are compared again: renamed on both sides
    assert again["tasks_rename"] == [] and len(again["tasks_rename_conflicts"]) == 1


def test_a_task_renamed_again_here_sends_no_older_name_to_the_tool(tmp_path, monkeypatch):
    env = make_env(tmp_path, monkeypatch)
    first_push(env)
    TaskStore(env.dir).rename(1, "T final")
    p = cvat_plan(env)
    TaskStore(env.dir).rename(1, "T final 2")
    cvat_apply(env, p["plan_id"])
    assert env.server.tasks[env.tid].name == "T"
    result = cvat_apply(env, cvat_plan(env)["plan_id"])
    assert result["tasks_renamed"] == 1 and env.server.tasks[env.tid].name == "T final 2"


def test_a_project_renamed_here_after_the_comparison_keeps_its_new_name(tmp_path, monkeypatch):
    env = make_env(tmp_path, monkeypatch)
    first_push(env)
    env.server.projects[env.pid]["name"] = "Pets revisado"
    p = cvat_plan(env)
    assert p["project_rename"]["new"] == "Pets revisado"
    env.store.update(env.project.id, name="Pets final")
    result = cvat_apply(env, p["plan_id"])
    assert env.store.get(env.project.id).name == "Pets final"
    assert not result["project_renamed"] and any("renamed again" in w for w in result["warnings"])
