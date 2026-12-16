"""The comparison of one image on both sides (the whole plan is tested through the engine cases)."""

from types import SimpleNamespace

import pytest
from sync_fakes import box

from activelabel.annotations import links
from activelabel.images.manifest import ACTIVE
from activelabel.labels.tasks import Task
from activelabel.sync import compare
from activelabel.sync.constants import (
    CONFLICT,
    GONE,
    PULL,
    PULL_ONLY,
    PUSH,
    PUSH_ONLY,
    REMOVE_LOCAL,
    REMOVE_REMOTE,
    RESTORE_LOCAL,
    RESTORE_REMOTE,
    SAME,
)
from activelabel.sync.remote import RemoteItem
from activelabel.workspace.projects import Project

CAT, MOVED = [box("cat")], [box("cat", 0.5, 0.5)]
PROJECT = Project(1, "P", "", Task.DETECTION, ["cat"])


class Progress:
    def check(self):
        pass


def test_decide_follows_the_side_that_changed_since_the_last_sync():
    entry = links.base_entry("1:0", CAT)
    assert compare._decide(entry, CAT, CAT) == SAME
    assert compare._decide(entry, CAT, MOVED) == PULL
    assert compare._decide(entry, MOVED, CAT) == PUSH
    assert compare._decide(entry, MOVED, [box("cat", 0.7, 0.7)]) == CONFLICT
    assert compare._decide(None, [], CAT) == PULL  # never synchronised: the empty side takes the other
    assert compare._decide(None, CAT, []) == PUSH


@pytest.mark.parametrize(
    ("here", "there", "removed", "recorded", "expected"),
    [
        (False, False, False, False, (GONE, "")),
        (False, False, True, False, (SAME, "")),
        (True, False, True, True, (RESTORE_REMOTE, "")),
        (True, False, False, True, (REMOVE_LOCAL, "")),
        (False, True, True, True, (RESTORE_LOCAL, "")),
        (False, True, True, False, (SAME, "")),  # deleted for good here
        (False, True, False, True, (REMOVE_REMOTE, "")),
    ],
)
def test_an_image_missing_on_one_side(here, there, removed, recorded, expected):
    entry = links.base_entry("1:0", CAT, removed=removed)
    item = RemoteItem("1:0", "a.png", 10, 10, CAT) if there else None
    base = links.base_labels(entry)
    assert compare._image_action(PROJECT, item, entry, base, CAT, CAT, here, recorded) == expected


def test_a_change_on_the_side_that_lost_the_image_is_a_conflict():
    entry = links.base_entry("1:0", CAT)
    base = links.base_labels(entry)
    item = RemoteItem("1:0", "a.png", 10, 10, MOVED)
    assert compare._image_action(PROJECT, None, entry, base, MOVED, [], True, True) == (
        CONFLICT,
        "removed_remote",
    )
    assert compare._image_action(PROJECT, item, entry, base, [], MOVED, False, True) == (
        CONFLICT,
        "removed_local",
    )


def test_one_winning_side_turns_conflicts_and_removals_its_way():
    assert compare._directed(CONFLICT, "labels", PULL_ONLY, True, True) == PULL
    assert compare._directed(PUSH, "", PULL_ONLY, True, True) == PULL
    assert compare._directed(REMOVE_LOCAL, "", PUSH_ONLY, True, False) == RESTORE_REMOTE
    assert compare._directed(REMOVE_REMOTE, "", PULL_ONLY, False, True) == SAME  # cannot be brought back


def test_compare_images_records_pulls_and_never_sent_images():
    records = {i: SimpleNamespace(name=f"{i}.png", status=ACTIVE) for i in ("a", "b", "c")}
    item = RemoteItem("1:0", "a.png", 10, 10, MOVED)
    sides = compare.Sides(
        PROJECT,
        records,
        {"a": CAT, "b": CAT, "c": CAT},
        {"a": links.base_entry("1:0", CAT), "b": links.base_entry("9:0", CAT)},
        {"1:0": item},
        {},
    )
    found = compare.compare_images(sides, ["a", "b", "c"], {"1"}, {"1"}, "both", Progress())
    assert found.decisions["a"]["action"] == PULL and found.pull_new["a"] == MOVED
    assert found.remote_labels["1:0"] == [lb.as_dict() for lb in MOVED]
    assert "b" not in found.decisions  # its task is not read
    assert found.unsynced == ["c"]


def test_a_conflict_is_listed_with_both_sides():
    records = {"a": SimpleNamespace(name="a.png", status=ACTIVE)}
    sides = compare.Sides(
        PROJECT,
        records,
        {"a": MOVED},
        {"a": links.base_entry("1:0", CAT)},
        {"1:0": RemoteItem("1:0", "a.png", 10, 10, [box("cat", 0.7, 0.7)])},
        {},
    )
    found = compare.compare_images(sides, ["a"], {"1"}, {"1"}, "both", Progress())
    (conflict,) = found.conflicts
    assert conflict["name"] == "a.png" and conflict["kind"] == "labels"
    assert conflict["local"]["labels"] == conflict["remote"]["labels"] == 1
