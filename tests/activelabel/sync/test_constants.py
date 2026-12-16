"""constants"""

import pytest
from engine_cases import (
    CAT,
    CAT2,
    CAT3,
    apply,
    build,
    env,  # noqa: F401  (pytest fixtures)
    local,
    make_conflicts,
    plan,
    set_local,
    set_remote,
)

from activelabel.annotations import links
from activelabel.sync import constants


def test_invalid_choice_is_refused(env):
    make_conflicts(env)
    p = plan(env)
    with pytest.raises(constants.SyncError):
        apply(env, p["plan_id"], {env.ids[0]: "both"})
    with pytest.raises(constants.SyncError):
        apply(env, p["plan_id"], default="maybe")


def test_refuses_when_remote_changed_after_plan(env):
    set_local(env, 0, CAT2)
    p = plan(env)
    assert p["push"] == 1
    set_remote(env, "img0.png", CAT3)
    before = list(env.remote.calls)
    with pytest.raises(constants.RemoteChanged, match="Synchronise again"):
        apply(env, p["plan_id"])
    assert env.remote.calls == before and local(env, 0)[0].bbox == CAT2[0].bbox


def test_refuses_when_remote_item_vanished(env):
    set_remote(env, "img1.png", CAT2)
    p = plan(env)
    assert p["pull"] == 1
    env.remote.projects[env.rid]["items"].clear()
    with pytest.raises(constants.RemoteChanged):
        apply(env, p["plan_id"])


def test_refuses_when_local_changed_after_plan(env):
    set_remote(env, "img1.png", CAT2)
    p = plan(env)
    set_local(env, 1, CAT3)
    with pytest.raises(constants.RemoteChanged, match="annotations changed"):
        apply(env, p["plan_id"])
    assert local(env, 1)[0].bbox == CAT3[0].bbox


def test_create_remote_on_apply_only(tmp_path):
    e = build(tmp_path, 2, {0: CAT})
    with pytest.raises(constants.SyncError, match="no remote project"):
        plan(e)
    p = plan(e, create=True)
    assert p["create"] is True and [t["images"] for t in p["tasks_create"]] == [2] and e.remote.projects == {}
    assert apply(e, p["plan_id"])["tasks_created"] == 1
    (rid,) = e.remote.projects
    assert e.remote.projects[rid]["name"] == f"ActiveLabel {e.project.id} - Pets"
    assert links.get_link(e.dir, "cvat")["remote_id"] == rid
    e.rid = rid
    assert plan(e)["unchanged"] == 2
