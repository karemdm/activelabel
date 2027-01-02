"""The steps of applying a plan that need no tool: the action of each image and the counts."""

import pytest
from cvat_roundtrip_cases import H, W, apply, first_push, make_env, plan, rel_box, sync
from engine_tasks_cases import apply as tasks_apply
from engine_tasks_cases import build as tasks_build
from engine_tasks_cases import plan as tasks_plan
from raisers import Raises
from sample_images import make_image

from activelabel.annotations import links
from activelabel.core.constants import ACTIVE, EXCLUDED
from activelabel.core.storage import read_json, write_json
from activelabel.images.ingest import ingest_folder
from activelabel.images.manifest import Manifest
from activelabel.sync import pending_tasks
from activelabel.sync.apply_steps import action_counts, final_actions, ids_of
from activelabel.sync.constants import (
    ADD,
    CONFLICT,
    GONE,
    PULL,
    PUSH,
    REMOVE_REMOTE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
    SyncError,
)
from activelabel.sync.contract import ToolError
from activelabel.sync.cvat import api as cvat_api
from activelabel.sync.cvat import upload
from activelabel.sync.plan_files import load_plan
from activelabel.workspace.image_removal import delete_images
from activelabel.workspace.tasks_store import ImageTask, TaskStore, jobs


def plan_of(decisions, tasks_delete=None):
    """A saved plan with these decisions.

    Args:
        decisions: ``{image_id: decision}``.
        tasks_delete: tasks deleted here, as in a plan.

    Returns:
        The plan.
    """
    return {"decisions": decisions, "tasks_delete": tasks_delete or []}


def test_the_plan_actions_are_kept_and_conflicts_follow_their_resolution():
    plan = plan_of(
        {
            "a": {"action": PULL, "key": "1:0"},
            "b": {"action": CONFLICT, "key": "1:1"},
            "c": {"action": CONFLICT, "kind": "removed_local", "key": "1:2"},
        }
    )
    actions, left = final_actions(plan, {"b": "local", "c": "remote"}, None, False)
    assert actions == {"a": PULL, "b": PUSH, "c": RESTORE_LOCAL}
    assert left == 0


def test_conflicts_without_a_resolution_use_the_default_or_stay():
    plan = plan_of({"a": {"action": CONFLICT, "key": "1:0"}, "b": {"action": CONFLICT, "key": "1:1"}})
    assert final_actions(plan, {}, "remote", False) == ({"a": PULL, "b": PULL}, 0)
    assert final_actions(plan, {"a": "local"}, None, False) == ({"a": PUSH}, 1)


def test_an_invalid_choice_is_refused():
    with pytest.raises(SyncError):
        final_actions(plan_of({"a": {"action": CONFLICT, "key": "1:0"}}), {"a": "both"}, None, False)


def test_remote_frames_of_a_deleted_task_stay_unless_tasks_are_deleted_too():
    plan = plan_of(
        {"a": {"action": REMOVE_REMOTE, "key": "7:0"}, "b": {"action": REMOVE_REMOTE, "key": "8:0"}},
        tasks_delete=[{"remote_task": 7}],
    )
    assert final_actions(plan, {}, None, False)[0] == {"b": REMOVE_REMOTE}
    assert final_actions(plan, {}, None, True)[0] == {"a": REMOVE_REMOTE, "b": REMOVE_REMOTE}


def test_ids_and_counts_by_action():
    actions = {"a": PULL, "b": PUSH, "c": SAME, "d": GONE, "e": REMOVE_REMOTE, "f": RESTORE_REMOTE}
    assert ids_of(actions, SAME, GONE) == ["c", "d"]
    assert action_counts(actions) == {
        "pulled": 1,
        "pushed": 1,
        "removed_remote": 1,
        "restored_remote": 1,
        "unchanged": 2,
    }


class SecondFails:
    """A remote call that works once, then fails as CVAT does at its plan limit."""

    def __init__(self, real):
        self.real, self.calls = real, 0

    def __call__(self, *args, **kw):
        self.calls += 1
        if self.calls > 1:
            raise ToolError("plan limit", "cvat_plan_limit")
        return self.real(*args, **kw)


def test_classes_created_by_an_apply_that_fails_before_any_task_are_removed_again(tmp_path, monkeypatch):
    """#3937: the review lists them; a failure before anything is sent leaves the tool as it was."""
    env = tasks_build(tmp_path)
    info = env.remote.seed("Team project", classes=("cat",))
    p = tasks_plan(env, remote_id=info.id)
    assert p["classes_new"] == ["dog"] and len(p["tasks_create"]) == 2
    monkeypatch.setattr(env.remote, "add_task", Raises(ToolError("plan limit", "cvat_plan_limit")))
    with pytest.raises(ToolError):
        tasks_apply(env, p["plan_id"])
    assert env.remote.projects[info.id]["classes"] == ["cat"]
    assert ("drop_classes", {"dog": "1"}) in env.remote.calls


def test_classes_created_with_a_task_sent_stay_when_a_later_step_fails(tmp_path, monkeypatch):
    env = tasks_build(tmp_path)
    info = env.remote.seed("Team project", classes=("cat",))
    p = tasks_plan(env, remote_id=info.id)
    monkeypatch.setattr(env.remote, "add_task", SecondFails(env.remote.add_task))
    with pytest.raises(ToolError):
        tasks_apply(env, p["plan_id"])
    assert env.remote.projects[info.id]["classes"] == ["cat", "dog"]
    assert not any(c[0] == "drop_classes" for c in env.remote.calls)


def _deleted_and_back_on_both_sides(tmp_path, monkeypatch):
    """Image 1 deleted here and sent, then back here and in CVAT before the next sync (#4322).

    Args:
        tmp_path: pytest temp dir.
        monkeypatch: pytest monkeypatch.

    Returns:
        The environment, after the sync that finds the image equal on both sides.
    """
    env = make_env(tmp_path, monkeypatch, labels={1: [rel_box("cat", 20, 20, 80, 60)]})
    first_push(env)
    manifest = Manifest(env.dir)
    manifest.set_status([env.ids[1]], EXCLUDED, "test")
    sync(env)
    assert env.server.tasks[env.tid].deleted == [1]
    manifest.set_status([env.ids[1]], ACTIVE)
    env.server.tasks[env.tid].deleted = []  # restored in CVAT by someone else
    p, _ = sync(env)
    assert p["restore_local"] == p["restore_remote"] == p["remove_remote"] == p["remove_local"] == 0
    return env


def test_an_image_back_on_both_sides_deleted_here_again_is_deleted_in_the_tool(tmp_path, monkeypatch):
    env = _deleted_and_back_on_both_sides(tmp_path, monkeypatch)
    Manifest(env.dir).set_status([env.ids[1]], EXCLUDED, "test")
    p = plan(env)
    assert p["remove_remote"] == 1 and p["restore_local"] == 0


def test_an_image_back_on_both_sides_deleted_in_the_tool_again_is_deleted_here(tmp_path, monkeypatch):
    env = _deleted_and_back_on_both_sides(tmp_path, monkeypatch)
    env.server.delete_frames(env.tid, [1])
    p = plan(env)
    assert p["remove_local"] == 1 and p["restore_remote"] == 0


class FrameMetaFails:
    """A fake CVAT hook: once a task is created, the PATCH of its frames meta fails (a timeout)."""

    def __init__(self, server):
        self.server = server

    def __call__(self):
        newest = max(self.server.tasks)
        self.server.fail[("PATCH", f"/api/tasks/{newest}/data/meta")] = 504


def test_classes_sent_with_a_task_stay_when_its_deleted_frames_fail(tmp_path, monkeypatch):
    """#4321: the task exists in the tool with shapes of the new class, so the class is not removed."""
    env = make_env(tmp_path, monkeypatch, labels={0: [rel_box("dog", 20, 20, 80, 60)]})
    Manifest(env.dir).set_status([env.ids[1]], EXCLUDED, "test")
    pid = env.server.add_project("Team project", ["cat"])["id"]
    p = plan(env, remote_id=str(pid))
    env.server.after[("POST", "/api/tasks")] = FrameMetaFails(env.server)
    with pytest.raises(ToolError):
        apply(env, p["plan_id"])
    assert env.server.label_names(pid) == ["cat", "dog"]
    (task,) = env.server.tasks.values()
    dog = env.server.label_id(pid, "dog")
    assert [s["label_id"] for s in env.server.annotations(task.id)["shapes"]] == [dog]
    env.server.after.clear()
    env.server.fail.clear()
    again = plan(env)  # linked, with its excluded image still there: the next sync deletes that frame
    assert again["tasks_create"] == [] and again["remove_remote"] == 1


class SecondTaskDataFails:
    """A fake CVAT hook: once a second task is created, the upload of its images fails."""

    def __init__(self, server):
        self.server = server

    def __call__(self):
        if len(self.server.tasks) == 2:
            self.server.fail[("POST", f"/api/tasks/{max(self.server.tasks)}/data")] = 500


def test_a_task_created_before_a_failure_is_in_the_link_and_not_created_again(tmp_path, monkeypatch):
    """#4320: the task sent before the failure is linked at once, so no sync sends it a second time."""
    env = make_env(tmp_path, monkeypatch, count=4, labels={0: [rel_box("cat", 20, 20, 80, 60)]})
    two = [
        ImageTask(1, "A", "2026-01-01T00:00:00", None, env.ids[:2]),
        ImageTask(2, "B", "2026-01-01T00:00:00", None, env.ids[2:]),
    ]
    write_json(env.dir / "tasks.json", {"next_id": 3, "tasks": [t.as_dict() for t in two]})
    pid = env.server.add_project("Pets", ["cat", "dog"])["id"]
    p = plan(env, remote_id=str(pid))
    env.server.after[("POST", "/api/tasks")] = SecondTaskDataFails(env.server)
    with pytest.raises(ToolError):
        apply(env, p["plan_id"])
    first = min(env.server.tasks)
    link = links.get_link(env.dir, "cvat") or {}
    assert str(link["tasks"]["1"]["remote_task"]) == str(first)
    assert [link["items"][i]["key"] for i in env.ids[:2]] == [f"{first}:0", f"{first}:1"]
    env.server.after.clear()
    env.server.fail.clear()
    again = plan(env, scope="task", task_id=1)
    assert again["tasks_create"] == []
    assert [t["task"] for t in plan(env)["tasks_create"]] == [2]


def test_a_task_first_sent_after_images_were_deleted_keeps_its_jobs_on_both_sides(tmp_path, monkeypatch):
    """#4317: 30 images in jobs of 10, 3 deleted from job 2: CVAT gets the jobs as they are (10, 7, 10)."""
    env = make_env(tmp_path, monkeypatch, count=30, job_size=10)
    delete_images(env.dir, Manifest(env.dir), env.ids[12:15])
    assert [len(j.image_ids) for j in jobs(TaskStore(env.dir).get(1))] == [10, 7, 10]
    first_push(env)
    here = [(j.n, j.first - 1, j.last - 1) for j in jobs(TaskStore(env.dir).get(1))]
    there = [(n + 1, j["start_frame"], j["stop_frame"]) for n, j in enumerate(env.server.jobs_of(env.tid))]
    assert here == there == [(1, 0, 9), (2, 10, 16), (3, 17, 26)]


def test_a_task_whose_job_file_mapping_is_refused_has_its_jobs_cut_like_cvat(tmp_path, monkeypatch):
    """#4317: a CVAT that refuses the mapping cuts plain chunks of 10: the jobs here follow."""
    env = make_env(tmp_path, monkeypatch, count=30, job_size=10)
    env.server.mapping = False
    delete_images(env.dir, Manifest(env.dir), env.ids[12:15])
    first_push(env)
    here = [(j.n, j.first - 1, j.last - 1) for j in jobs(TaskStore(env.dir).get(1))]
    there = [(n + 1, j["start_frame"], j["stop_frame"]) for n, j in enumerate(env.server.jobs_of(env.tid))]
    assert here == there == [(1, 0, 9), (2, 10, 19), (3, 20, 26)]


def test_images_added_in_tasks_already_sent_stay_linked_when_a_later_task_fails(tmp_path, monkeypatch):
    """#4521: ``add`` sends a task per batch; a failing batch does not lose the batches already sent."""
    env = make_env(tmp_path, monkeypatch, count=1)
    first_push(env)
    folder = tmp_path / "more"
    for i in range(3):
        make_image(folder / f"new{i}.png", size=(W, H), seed=20 + i, fmt="PNG")
    ingest_folder(Manifest(env.dir), folder, folder)
    added = [r.id for r in Manifest(env.dir).all() if r.name.startswith("new")]
    data = read_json(env.dir / "tasks.json")
    data["tasks"][0]["images"] += added  # images added to a task already in CVAT (an older link)
    write_json(env.dir / "tasks.json", data)
    monkeypatch.setattr(cvat_api, "BATCH", 1)
    monkeypatch.setattr(upload, "BATCH", 1)
    p = plan(env)
    assert [d["action"] for d in p_decisions(env, p).values()].count(ADD) == 3
    with pytest.MonkeyPatch.context() as cut:
        cut.setattr(upload.CvatUpload, "_wait_ready", SecondFails(upload.CvatUpload._wait_ready))
        with pytest.raises(ToolError):
            apply(env, p["plan_id"])
    assert len(env.server.tasks) == 2  # the first task and the first batch; the failed batch is deleted
    linked = links.get_link(env.dir, "cvat")["items"]
    assert len(linked) == 2  # the image of the first batch is linked
    again = plan(env)
    assert again["tasks_new"] == []
    assert [d["action"] for d in p_decisions(env, again).values()].count(ADD) == 2
    apply(env, again["plan_id"])
    assert len(env.server.tasks) == 4
    assert plan(env)["tasks_new"] == []
    assert pending_tasks.pending(env.dir, "cvat") == []


def p_decisions(env, summary):
    """The decisions of a saved plan.

    Args:
        env: the environment.
        summary: the plan summary.

    Returns:
        The decisions by image id.
    """
    return load_plan(env.dir, summary["plan_id"])["decisions"]
