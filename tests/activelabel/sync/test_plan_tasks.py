"""plan"""

from engine_tasks_cases import _set_tasks, apply, env, plan, remote_name, remote_project_name, synced  # noqa: F401  (pytest fixtures)
from sync_fakes import SETTINGS

from activelabel.annotations import links
from activelabel.sync import remote_import
from activelabel.workspace.tasks_store import ImageTask, TaskStore


def test_a_cut_off_upload_is_closed_by_the_plan_and_created(env):
    """An open task with no chunk for long was cut off: the plan closes it, as the list shows (#903)."""
    cut = ImageTask(
        1, "Cut", "2026-01-01T00:00:00", None, env.ids[:3], open=True, touched="2020-01-01T00:00:00"
    )
    _set_tasks(env, cut)
    p = plan(env, create=True)
    assert 1 in {t["task"] for t in p["tasks_create"]}
    saved = TaskStore(env.dir).get(1)
    assert (saved.open, saved.incomplete) == (False, True)


def test_a_task_renamed_here_is_renamed_in_the_tool(synced):
    env = synced
    TaskStore(env.dir).rename(1, "Alpha two")
    p = plan(env)
    assert p["tasks_rename"] == [
        {"task": 1, "remote_task": env.tids[1], "old": "Alpha", "new": "Alpha two", "direction": "push"}
    ]
    result = apply(env, p["plan_id"])
    assert result["tasks_renamed"] == 1 and result["warnings"] == []
    assert ("rename_task", env.tids[1], "Alpha two") in env.remote.calls
    assert remote_name(env, 1) == "Alpha two" and remote_name(env, 2) == "Beta"
    assert links.get_link(env.dir, "cvat")["tasks"]["1"]["name"] == "Alpha two"
    assert plan(env)["tasks_rename"] == []  # nothing left to send


def test_a_task_renamed_on_both_sides_keeps_both_names_and_warns(synced):
    env = synced
    TaskStore(env.dir).rename(1, "Here")
    env.remote.task_meta[env.rid][env.tids[1]]["name"] = "There"
    p = plan(env)
    assert p["tasks_rename"] == [] and p["tasks_rename_conflicts"][0]["local"] == "Here"
    result = apply(env, p["plan_id"])
    assert result["tasks_renamed"] == 0 and len(result["warnings"]) == 1
    assert TaskStore(env.dir).get(1).name == "Here" and remote_name(env, 1) == "There"
    assert plan(env)["tasks_rename_conflicts"]  # still reported until one side is changed


def test_a_project_renamed_here_is_renamed_in_the_tool(synced):
    env = synced
    env.store.update(env.project.id, name="Renamed here")
    p = plan(env)
    assert p["project_rename"] == {
        "old": f"ActiveLabel {env.project.id} - {env.project.name}",
        "new": f"ActiveLabel {env.project.id} - Renamed here",
        "direction": "push",
    }
    result = apply(env, p["plan_id"])
    assert result["project_renamed"] is True and result["warnings"] == []
    assert remote_project_name(env) == f"ActiveLabel {env.project.id} - Renamed here"
    assert links.get_link(env.dir, "cvat")["remote_name"] == remote_project_name(env)
    again = plan(env)
    assert again["project_rename"] is None and again["project_rename_conflict"] is None


def test_a_project_imported_from_the_tool_keeps_the_plain_name_there(synced):
    env = synced
    link = links.get_link(env.dir, "cvat")
    link["remote_name"] = "Street"  # imported: the remote project never had the ActiveLabel prefix
    links.save_link(env.dir, "cvat", link)
    env.remote.projects[env.rid]["name"] = "Street"
    env.store.update(env.project.id, name="Street")
    assert plan(env)["project_rename"] is None
    env.store.update(env.project.id, name="Roads")
    p = plan(env)
    assert (p["project_rename"]["old"], p["project_rename"]["new"]) == ("Street", "Roads")
    apply(env, p["plan_id"])
    assert remote_project_name(env) == "Roads"


def test_a_push_does_not_rename_a_project_whose_names_differ_since_the_link(synced):
    """#3941: a project linked to a CVAT project of another name is not renamed there by a push."""
    env = synced
    link = links.get_link(env.dir, "cvat")
    env.remote.projects[env.rid]["name"] = "Team project"
    links.save_link(env.dir, "cvat", {**link, "remote_name": "Team project", "local_name": env.project.name})
    p = plan(env, direction="push")
    assert p["project_rename"] is None and p["project_rename_conflict"] is None
    apply(env, p["plan_id"])
    assert remote_project_name(env) == "Team project"
    env.store.update(env.project.id, name="Renamed here")  # a rename made here after the link is sent
    again = plan(env, direction="push")["project_rename"]
    assert (again["old"], again["new"], again["direction"]) == ("Team project", "Renamed here", "push")


def test_a_refused_project_rename_keeps_both_names_and_the_rest_of_the_comparison(synced):
    """#3941: the rename is its own choice in the review; refused, it is not offered again."""
    env = synced
    env.store.update(env.project.id, name="Renamed here")
    TaskStore(env.dir).rename(1, "Alpha two")
    p = plan(env)
    assert p["project_rename"]["direction"] == "push"
    result = apply(env, p["plan_id"], rename_project=False)
    assert result["project_renamed"] is False and result["tasks_renamed"] == 1
    assert remote_project_name(env) == f"ActiveLabel {env.project.id} - {env.project.name}"
    assert env.store.get(env.project.id).name == "Renamed here"
    assert not any(c[0] == "rename_project" for c in env.remote.calls)
    again = plan(env)
    assert again["project_rename"] is None and again["project_rename_conflict"] is None


def test_a_name_typed_at_the_import_stays_here_and_is_not_offered_to_the_tool(synced):
    """#695: the remote project keeps its own name; the typed one is not a rename made here."""
    env = synced
    links.remove_link(env.dir, "cvat")
    env.remote.projects[env.rid]["name"] = "Street"
    env.store.update(env.project.id, name="meu_dataset_round_1")
    info = env.remote.info(env.rid)
    remote_import.link_from_items(
        env.store, env.project.id, "cvat", info, env.remote.items(SETTINGS, env.rid, None)
    )
    link = links.get_link(env.dir, "cvat")
    assert (link["remote_name"], link["local_name"]) == ("Street", "meu_dataset_round_1")
    p = plan(env)
    assert p["project_rename"] is None and p["project_rename_conflict"] is None
    apply(env, p["plan_id"])
    assert remote_project_name(env) == "Street"
    assert links.get_link(env.dir, "cvat")["local_name"] == "meu_dataset_round_1"
    env.store.update(env.project.id, name="Roads")  # a later rename here is offered as usual
    again = plan(env)["project_rename"]
    assert (again["old"], again["new"], again["direction"]) == ("Street", "Roads", "push")
    env.remote.projects[env.rid]["name"] = "Avenue"  # and both sides renamed is a conflict
    assert plan(env)["project_rename_conflict"] == {"local": "Roads", "remote": "Avenue"}
