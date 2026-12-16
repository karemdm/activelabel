"""plan"""

import pytest
from engine_cases import (
    CAT,
    CAT2,
    apply,
    env,  # noqa: F401  (pytest fixtures)
    plan,
    set_remote,
)

from activelabel.annotations import links
from activelabel.sync import constants, plan_files


def test_first_sync_creates_link_with_bases(env):
    link = links.get_link(env.dir, "cvat")
    assert link["remote_id"] == env.rid and link["remote_name"] == "Pets remote"
    assert set(link["items"]) == set(env.ids)
    assert link["items"][env.ids[0]]["base"] == links.label_hash(CAT)
    assert link["items"][env.ids[0]]["key"] == env.remote.key_of(env.rid, "img0.png")


def test_unknown_plan(env):
    with pytest.raises(constants.SyncError):
        apply(env, "abcdef12")
    assert plan_files.load_plan(env.dir, "../../x") is None


def test_plan_is_saved_and_consumed(env):
    set_remote(env, "img1.png", CAT2)
    p = plan(env)
    saved = plan_files.load_plan(env.dir, p["plan_id"])
    assert saved["remote_labels"] and saved["decisions"][env.ids[1]]["action"] == "pull"
    apply(env, p["plan_id"])
    assert plan_files.load_plan(env.dir, p["plan_id"]) is None
