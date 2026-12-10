"""The steps of applying a plan that need no tool: the action of each image and the counts."""

import pytest

from activelabel.sync.apply_steps import _action_counts, _final_actions, _ids_of
from activelabel.sync.constants import (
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
    actions, left = _final_actions(plan, {"b": "local", "c": "remote"}, None, False)
    assert actions == {"a": PULL, "b": PUSH, "c": RESTORE_LOCAL}
    assert left == 0


def test_conflicts_without_a_resolution_use_the_default_or_stay():
    plan = plan_of({"a": {"action": CONFLICT, "key": "1:0"}, "b": {"action": CONFLICT, "key": "1:1"}})
    assert _final_actions(plan, {}, "remote", False) == ({"a": PULL, "b": PULL}, 0)
    assert _final_actions(plan, {"a": "local"}, None, False) == ({"a": PUSH}, 1)


def test_an_invalid_choice_is_refused():
    with pytest.raises(SyncError):
        _final_actions(plan_of({"a": {"action": CONFLICT, "key": "1:0"}}), {"a": "both"}, None, False)


def test_remote_frames_of_a_deleted_task_stay_unless_tasks_are_deleted_too():
    plan = plan_of(
        {"a": {"action": REMOVE_REMOTE, "key": "7:0"}, "b": {"action": REMOVE_REMOTE, "key": "8:0"}},
        tasks_delete=[{"remote_task": 7}],
    )
    assert _final_actions(plan, {}, None, False)[0] == {"b": REMOVE_REMOTE}
    assert _final_actions(plan, {}, None, True)[0] == {"a": REMOVE_REMOTE, "b": REMOVE_REMOTE}


def test_ids_and_counts_by_action():
    actions = {"a": PULL, "b": PUSH, "c": SAME, "d": GONE, "e": REMOVE_REMOTE, "f": RESTORE_REMOTE}
    assert _ids_of(actions, SAME, GONE) == ["c", "d"]
    assert _action_counts(actions) == {
        "pulled": 1,
        "pushed": 1,
        "removed_remote": 1,
        "restored_remote": 1,
        "unchanged": 2,
    }
