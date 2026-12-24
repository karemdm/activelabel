"""plan"""

import pytest
from api_client import make_client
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
from activelabel.sync.constants import SyncError
from activelabel.sync.plan import make_plan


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


def test_the_cvat_synchronisation_of_a_regression_project_is_refused(tmp_path):
    client, state = make_client(tmp_path)
    client.post("/api/projects", json={"name": "R", "task": "regression", "classes": ["age"]})
    with pytest.raises(SyncError) as caught:
        make_plan(state.store, 1, "cvat", None, None, None)  # type: ignore[arg-type]
    assert getattr(caught.value, "code", "") == "cvat_not_for_regression"
