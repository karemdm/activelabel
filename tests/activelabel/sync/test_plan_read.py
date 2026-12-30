"""What a plan reads before comparing: the scope, the remote tasks to read and the task mapping."""

import pytest
from engine_cases import CAT2, env, plan, set_local  # noqa: F401  (pytest fixtures)

from activelabel.annotations import links
from activelabel.labels.tasks import Task
from activelabel.sync import plan_read
from activelabel.sync.constants import SyncError
from activelabel.workspace.projects import Project
from activelabel.workspace.tasks_store import ImageTask

TASKS = [
    ImageTask(1, "A", "", job_size=2, images=["a", "b", "c"]),
    ImageTask(2, "B", "", images=["d"]),
]


def request(scope="project", remote_tasks=None):
    return plan_read.Request(scope, 1, 2, "both", remote_tasks=remote_tasks)


def test_the_remote_project_is_named_after_the_project():
    assert plan_read.remote_name(Project(3, "Pets", "", Task.DETECTION)) == "ActiveLabel 3 - Pets"


def test_the_scope_gives_its_tasks_and_images():
    assert plan_read.scope_tasks(TASKS, "project", None, None) == (TASKS, ["a", "b", "c", "d"])
    assert plan_read.scope_tasks(TASKS, "task", 2, None) == ([TASKS[1]], ["d"])
    assert plan_read.scope_tasks(TASKS, "job", 1, 2) == ([TASKS[0]], ["c"])
    for scope, task, job in (("nope", None, None), ("task", 9, None), ("job", 1, 9)):
        with pytest.raises(SyncError):
            plan_read.scope_tasks(TASKS, scope, task, job)


def test_the_task_mapping_comes_from_the_link_or_the_keys_of_its_images():
    items = {"d": links.base_entry("8:0", [])}
    assert plan_read._task_mapping(TASKS, {"1": {"remote_task": 7}}, items) == {"1": "7", "2": "8"}


def test_the_remote_tasks_read_depend_on_the_scope():
    mapping, items = {"1": "7"}, {"d": links.base_entry("8:0", [])}
    remote = {"7", "8", "9"}
    assert plan_read._tasks_to_read(request(), TASKS, [], mapping, items, remote) is None
    assert plan_read._tasks_to_read(request(remote_tasks=["9", "5"]), TASKS, [], mapping, items, remote) == {
        "9"
    }
    scoped = plan_read._tasks_to_read(request("task"), TASKS, ["a", "d"], mapping, items, remote)
    assert scoped == {"7", "8"}


def test_a_link_of_another_server_is_refused_before_anything_is_read(env):
    """A project linked on another server (imported, or the server set up changed) never syncs into the
    project that has the same id on this one."""
    link = links.get_link(env.dir, "cvat")
    links.save_link(env.dir, "cvat", {**link, "url": f"https://another-cvat.test/projects/{env.rid}"})
    with pytest.raises(SyncError) as refused:
        plan(env)
    assert refused.value.code == "link_other_server"


def test_a_link_made_on_another_port_of_the_same_server_still_compares(env):
    """The server is its host and API path: a new port alone keeps the link (#3943)."""
    link = links.get_link(env.dir, "cvat")
    links.save_link(env.dir, "cvat", {**link, "url": f"http://remote:8080/projects/{env.rid}"})
    assert plan(env)["unchanged"] == 3


def test_the_classes_missing_in_the_tool_ignore_case_and_classes_renamed_there():
    project = Project(3, "Pets", "", Task.DETECTION, classes=["cat", "dog", "bird", "fish"])
    have = {"1": "Cat", "2": "kitten"}
    renames = [{"from": "bird", "to": "kitten"}]
    assert plan_read.missing_classes(project, have, renames) == ["dog", "fish"]


def test_a_plan_lists_the_classes_it_creates_in_the_tool_only_when_it_sends_something(env):
    """#3937: the remote project of ``env`` has only ``cat``; ``dog`` is created there by a push."""
    assert plan(env)["classes_new"] == []
    set_local(env, 0, CAT2)
    assert plan(env)["classes_new"] == ["dog"]
