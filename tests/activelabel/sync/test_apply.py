"""apply"""

import pytest
from engine_cases import (
    CAT,
    CAT2,
    CAT3,
    TINY,
    apply,
    build,
    env,  # noqa: F401  (pytest fixtures)
    local,
    make_conflicts,
    mark,
    plan,
    set_local,
    set_remote,
)
from sync_fakes import box

from activelabel.annotations import links
from activelabel.core.storage import write_json
from activelabel.images.manifest import Manifest
from activelabel.sync import diff as diffing
from activelabel.sync.cvat.http import RemoteNotFound
from activelabel.training.models.store import ModelStore


def test_nothing_changed(env):
    p = plan(env)
    assert (p["pull"], p["push"], p["add"], p["conflicts"], p["unchanged"]) == (0, 0, 0, [], 3)
    assert p["remote_only"] == {"count": 0, "examples": []}
    assert p["diff_pull"]["images_changed"] == 0 and p["diff_push"]["images_changed"] == 0


#: The counts the result card has a row for (``RESULT_KEYS`` in ``integrations/sync_block.js``;
#: tests/js/integrations/sync_block.test.mjs checks the rows and their texts with the same list).
RESULT_COUNTS = (
    "pulled",
    "pushed",
    "images_new",
    "labels_new",
    "removed_remote",
    "removed_local",
    "restored_remote",
    "restored_local",
    "tasks_created",
    "tasks_imported",
    "tasks_deleted",
    "tasks_kept_remote",
    "tasks_renamed",
    "project_renamed",
    "conflicts_left",
)


def test_the_result_carries_every_count_the_result_card_shows(env):
    """An apply answers each count the interface names, even when it is zero."""
    result = apply(env, plan(env)["plan_id"])
    assert not [key for key in RESULT_COUNTS if key not in result]


def test_pull_changed_remote(env):
    set_remote(env, "img1.png", CAT + [box("cat", 0.6, 0.6)])
    p = plan(env)
    assert (p["pull"], p["push"], p["add"]) == (1, 0, 0)
    assert p["diff_pull"]["images_changed"] == 1 and p["diff_pull"]["added"] == 1
    result = apply(env, p["plan_id"])
    assert result["pulled"] == 1 and result["pushed"] == 0 and result["backup"].endswith(".bak.json")
    assert (env.dir / result["backup"]).exists()
    assert len(local(env, 1)) == 2
    assert plan(env)["unchanged"] == 3  # the base was updated: the next comparison is clean


def test_push_changed_local(env):
    set_local(env, 2, CAT2)
    p = plan(env)
    assert (p["pull"], p["push"]) == (0, 1)
    assert p["diff_push"]["images_changed"] == 1 and p["diff_push"]["added"] == 1
    result = apply(env, p["plan_id"])
    assert result["pushed"] == 1
    assert env.remote.labels(env.rid, "img2.png")[0].bbox == CAT2[0].bbox
    assert ("write", [env.remote.key_of(env.rid, "img2.png")]) in env.remote.calls
    assert plan(env)["unchanged"] == 3


def test_both_changed_to_the_same_is_nothing(env):
    set_local(env, 0, CAT2)
    set_remote(env, "img0.png", [box("cat", 0.50001, 0.5)])
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"], p["unchanged"]) == (0, 0, [], 3)
    apply(env, p["plan_id"])
    assert links.get_link(env.dir, "cvat")["items"][env.ids[0]]["base"] == links.label_hash(CAT2)


def test_conflicts_listed_with_summary(env):
    make_conflicts(env)
    p = plan(env)
    assert len(p["conflicts"]) == 3 and p["pull"] == 0 and p["push"] == 0
    first = next(c for c in p["conflicts"] if c["image_id"] == env.ids[0])
    assert first["name"] == "img0.png"
    assert first["kind"] == "labels"
    assert first["local"] == {"labels": 1, "per_class": {"cat": 1}, "removed": False}
    assert first["remote"] == {"labels": 1, "per_class": {"cat": 1}, "removed": False}


def test_apply_resolutions_and_default(env):
    make_conflicts(env)
    p = plan(env)
    result = apply(env, p["plan_id"], {env.ids[0]: "remote"}, "local")
    assert (result["pulled"], result["pushed"], result["conflicts_left"]) == (1, 2, 0)
    assert local(env, 0)[0].bbox == CAT3[0].bbox  # the remote won
    assert env.remote.labels(env.rid, "img1.png")[0].bbox == CAT2[0].bbox  # ActiveLabel won
    assert env.remote.labels(env.rid, "img2.png")[0].bbox == CAT2[0].bbox


def test_unresolved_conflicts_are_left_alone(env):
    make_conflicts(env)
    p = plan(env)
    result = apply(env, p["plan_id"], {env.ids[1]: "local"})
    assert (result["pulled"], result["pushed"], result["conflicts_left"]) == (0, 1, 2)
    assert local(env, 0)[0].bbox == CAT2[0].bbox
    assert len(plan(env)["conflicts"]) == 2  # still conflicts next time


def test_excluded_image_missing_remotely_is_not_added(env):
    # linked images whose remote item disappeared are now removed locally (remove_local), not re-added;
    # the excluded one is removed on both sides (unchanged)
    env.remote.projects[env.rid]["items"].clear()
    Manifest(env.dir).set_status([env.ids[0]], "excluded", "test")
    p = plan(env)
    assert (p["add"], p["remove_local"], p["unchanged"]) == (0, 2, 1)


def test_classes_both_ways(env):
    set_remote(env, "img1.png", [box("bird")])
    p = plan(env)
    assert p["diff_pull"]["unknown_classes"] == ["bird"]
    result = apply(env, p["plan_id"])
    assert result["new_classes"] == ["bird"]
    assert "bird" in env.store.get(env.project.id).classes
    # a local class the remote project does not know is added to it when something is pushed
    env.store.update(env.project.id, classes=[*env.store.get(env.project.id).classes, "fish"])
    set_local(env, 2, [box("fish")])
    apply(env, plan(env)["plan_id"])
    assert "fish" in env.remote.projects[env.rid]["classes"]


def test_remote_class_case_is_matched(env):
    set_remote(env, "img1.png", [box("CAT", 0.4)])
    p = plan(env)
    assert p["diff_pull"]["unknown_classes"] == []
    apply(env, p["plan_id"])
    assert local(env, 1)[0].label == "cat"


def test_unknown_base_empty_side_loses(tmp_path):
    e = build(tmp_path, 3, {0: CAT, 2: CAT2})
    info = e.remote.seed("R", [("img0.png", []), ("img1.png", CAT), ("img2.png", CAT3)])
    p = plan(e, remote_id=info.id)
    assert (p["pull"], p["push"], len(p["conflicts"])) == (1, 1, 1)
    assert p["conflicts"][0]["name"] == "img2.png"


def test_plan_uses_name_lookup_when_not_linked(tmp_path):
    e = build(tmp_path, 2, {0: CAT})
    info = e.remote.seed(f"ActiveLabel {e.project.id} - Pets", [("img0.png", CAT)])
    p = plan(e)
    assert p["remote"]["id"] == info.id and p["add"] == 1 and p["create"] is False


def test_pull_diff_matches_annotation_diff(env):
    set_remote(env, "img1.png", CAT2)
    p = plan(env)
    assert p["diff_pull"] == diffing.diff(env.dir, [env.ids[1]], {env.ids[1]: CAT2}, env.project)


def test_a_local_edit_after_the_plan_of_an_unchanged_image_is_sent_next_time(env):
    first = plan(env)
    assert first["unchanged"] == 3
    set_local(env, 0, CAT2)  # a review applied after the comparison, before the apply
    apply(env, first["plan_id"])
    after = plan(env)
    assert after["push"] == 1 and after["unchanged"] == 2 and not after["conflicts"]


def test_a_remote_edit_after_the_plan_of_an_unchanged_image_is_pulled_next_time(env):
    first = plan(env)
    set_remote(env, "img1.png", CAT2)
    apply(env, first["plan_id"])
    assert plan(env)["pull"] == 1


def test_a_class_renamed_in_the_tool_is_renamed_in_the_saved_models_too(env):
    """The class list of a saved model is the names of its weights' indexes: the name follows (#521)."""
    models = ModelStore(env.dir)
    models.path(1).mkdir(parents=True)
    write_json(
        models.path(1) / "model.json", {"number": 1, "created": "t", "run": 1, "classes": ["cat", "dog"]}
    )
    env.remote.projects[env.rid]["classes"][0] = "kitten"
    for i in range(2):
        set_remote(env, f"img{i}.png", [box("kitten")])
    apply(env, plan(env)["plan_id"])
    card = models.get(1)
    assert card["classes"] == ["kitten", "dog"] and card["trained_classes"] == ["cat", "dog"]


def test_a_linked_project_deleted_in_the_tool_says_remote_gone(env):
    del env.remote.projects[env.rid]
    with pytest.raises(RemoteNotFound) as gone:
        plan(env)
    assert gone.value.code == "remote_gone"


def test_a_tiny_local_edit_is_not_seen_without_the_mark(env):
    set_local(env, 0, TINY)
    assert (plan(env)["push"], plan(env)["unchanged"]) == (0, 3)


def test_a_tiny_edit_made_in_activelabel_is_pushed(env):
    mark(env, 0, TINY)
    p = plan(env)
    assert (p["pull"], p["push"], p["conflicts"], p["unchanged"]) == (0, 1, [], 2)
    apply(env, p["plan_id"])
    assert env.remote.labels(env.rid, "img0.png")[0].bbox == TINY[0].bbox
    assert plan(env)["unchanged"] == 3  # the new base is the edited labels


def test_a_tiny_edit_with_a_remote_change_is_a_conflict(env):
    mark(env, 0, TINY)
    set_remote(env, "img0.png", CAT3)
    p = plan(env)
    assert (p["push"], p["pull"], len(p["conflicts"])) == (0, 0, 1)
