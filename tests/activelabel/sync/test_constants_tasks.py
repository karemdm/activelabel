"""constants"""

import pytest
from engine_tasks_cases import CAT2, apply, delete_local_task, env, plan, set_local, synced  # noqa: F401  (pytest fixtures)
from sync_fakes import SETTINGS

from activelabel.sync import constants


def test_scope_errors(synced):
    with pytest.raises(constants.SyncError, match="does not exist"):
        plan(synced, scope="task", task_id=99)
    with pytest.raises(constants.SyncError, match="job does not exist"):
        plan(synced, scope="job", task_id=1, job=9)
    with pytest.raises(constants.SyncError, match="scope"):
        plan(synced, scope="images")


def test_unknown_direction(synced):
    with pytest.raises(constants.SyncError, match="direction"):
        plan(synced, direction="sideways")


def test_task_with_frames_added_after_the_plan_is_refused(synced):
    env = synced
    beta = env.tids[2]
    delete_local_task(env, 2)
    p = plan(env)
    env.remote.put(env.rid, "late.png", [], key=f"{beta}:3")  # someone adds an image in the tool
    with pytest.raises(constants.RemoteChanged, match="added after"):
        apply(env, p["plan_id"], delete_tasks=True)
    assert not any(c[0] in ("delete_task", "set_frames") for c in env.remote.calls)
    assert beta in {t.id for t in env.remote.tasks(SETTINGS, env.rid)}


def test_two_plans_cannot_both_be_applied(synced):
    env = synced
    set_local(env, 0, CAT2)
    first, second = plan(env), plan(env)
    apply(env, first["plan_id"])
    env.remote.calls.clear()
    with pytest.raises(constants.RemoteChanged, match="link"):
        apply(env, second["plan_id"])
    assert env.remote.calls == []  # nothing was written
