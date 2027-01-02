"""A new version made from a previous one keeps the parts of the images already versioned (#975)."""

from collections import Counter

import pytest
from dataset_cases import balanced, build, part_of, plan, video_case

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.datasets.groups import Group, build_groups
from activelabel.datasets.inherit import Base, cut_slots, pin_groups
from activelabel.datasets.store import DatasetStore
from activelabel.images.curation_record import curation_path
from activelabel.images.manifest import Manifest


def _two_rounds(tmp_path, old=60, new=40, **first):
    """A project of ``old + new`` images in two tasks, and version 1 made from the first task only."""
    ids = list(balanced(old + new))
    pdir, project = build(tmp_path, balanced(old + new), tasks=[ids[:old], ids[old:]])
    v1 = plan(pdir, project, tasks=[1], **first)
    DatasetStore(pdir).create(v1)
    return pdir, project, v1, ids[:old], ids[old:]


def test_images_of_version_n_keep_their_part_and_the_test_takes_no_new_image(tmp_path):
    pdir, project, v1, old, new = _two_rounds(tmp_path)
    p = plan(pdir, project, base_version=1)
    before, after = part_of(v1), part_of(p)
    assert all(after[i] == before[i] for i in old)
    assert set(p.parts["test"]) == set(v1.parts["test"])  # no test image of v1 in train or val, no new one
    assert {after[i] for i in new} <= {"train", "val"}
    assert p.inherit["same_test"] and p.inherit["test_locked"] and p.inherit["version"] == 1
    assert p.inherit["slots"]["test"] == {"kept": len(v1.parts["test"]), "new": 0}
    assert sum(s["new"] for s in p.inherit["slots"].values()) == len(new)
    assert p.preview()["inherit"] == p.inherit
    assert plan(pdir, project, base_version=1).parts == p.parts  # same options, same result


def test_an_unlocked_test_part_takes_new_images_too(tmp_path):
    pdir, project, v1, old, new = _two_rounds(tmp_path)
    p = plan(pdir, project, base_version=1, lock_test=False)
    after = part_of(p)
    assert all(after[i] == part_of(v1)[i] for i in old)
    assert Counter(after[i] for i in new)["test"] > 0 and not p.inherit["same_test"]


def test_k_fold_images_keep_their_fold(tmp_path):
    split = {"test": 20}
    pdir, project, v1, old, new = _two_rounds(tmp_path, kfold=3, split=split)
    p = plan(pdir, project, base_version=1, kfold=3, split=split)
    fold_of = {i: n for n, f in enumerate(p.folds) for i in f}
    assert all(fold_of[i] == n for n, f in enumerate(v1.folds) for i in f)
    assert set(p.parts["test"]) == set(v1.parts["test"])
    assert all(i in fold_of for i in new)
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, base_version=1)  # v1 has folds, the new version would not
    assert caught.value.code == "base_version_mode" and caught.value.params == {"version": 1, "kfold": 3}


def test_a_new_image_follows_the_group_of_an_old_one(tmp_path):
    pdir, project, v1, old, new = _two_rounds(tmp_path)
    test_old, train_old = v1.parts["test"][0], v1.parts["train"][0]
    write_json(curation_path(pdir), {"duplicate_of": {new[0]: test_old, new[1]: train_old}})
    locked = plan(pdir, project, base_version=1)
    assert new[0] not in part_of(locked) and part_of(locked)[new[1]] == "train"
    assert locked.inherit["left_out"] == 1
    assert {"code": "inherit_left_out", "version": 1, "images": 1} in locked.warnings
    free = plan(pdir, project, base_version=1, lock_test=False)
    assert part_of(free)[new[0]] == "test"


def test_excluded_and_unlabelled_images_leave_their_part_and_are_counted(tmp_path):
    pdir, project, v1, old, new = _two_rounds(tmp_path)
    gone = v1.parts["train"][:2]
    Manifest(pdir).set_status(gone, "excluded")
    p = plan(pdir, project, base_version=1)
    assert not set(gone) & set(part_of(p))
    assert p.inherit["removed"] == {"excluded": 2, "unlabelled": 0, "other": 0}
    warning = next(w for w in p.warnings if w["code"] == "inherit_removed")
    assert warning["excluded"] == 2
    only_new = plan(pdir, project, base_version=1, tasks=[2])
    assert only_new.inherit["removed"]["other"] == len(old) - 2


def test_unknown_base_version_is_refused(tmp_path):
    pdir, project, *_ = _two_rounds(tmp_path)
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, base_version=9)
    assert caught.value.code == "base_version_not_found"


def test_pin_groups_sends_new_images_to_the_slot_of_most_old_ones():
    base = Base(1, {"a": "val", "b": "train", "c": "val", "d": "test"}, lock_test=True)
    groups = [Group(["a", "b", "c", "x"]), Group(["b", "d", "y"]), Group(["z"])]
    pinned, free, left_out = pin_groups(groups, base, {"x": {"cat"}})
    assert [g.images for g in pinned["val"]] == [["a", "c", "x"]]
    assert pinned["val"][0].classes == Counter({"cat": 1})
    assert [g.images for g in pinned["train"]] == [["b"], ["b", "y"]]  # a tie goes to the earliest part
    assert [g.images for g in free] == [["z"]] and left_out == []


def test_a_version_equal_to_the_one_it_starts_from_is_warned_of(tmp_path):
    """#1771: a new version from v1 with no new image was made without a word."""
    pdir, project, _, _, _ = _two_rounds(tmp_path)
    same = plan(pdir, project, tasks=[1], base_version=1)
    assert {"code": "inherit_identical", "version": 1} in same.warnings
    grown = plan(pdir, project, base_version=1)  # the new task brings new images
    assert all(w["code"] != "inherit_identical" for w in grown.warnings)


def _cut_video(n=80):
    """80 frames of video ``V``; the base has f00-f39 in train, f45-f79 in test (f40-f44: its gap)."""
    frames = [f"f{k:02d}" for k in range(n)]
    slot = {i: "train" for i in frames[:40]} | {i: "test" for i in frames[45:]}
    return frames, Base(1, slot, lock_test=False)


def test_pin_groups_keeps_the_gap_of_a_video_cut_in_the_base():
    frames, base = _cut_video()
    groups = build_groups(frames, dict.fromkeys(frames, "V"), {}, {i: {"a"} for i in frames})
    slots, gap = cut_slots({"V": frames}, base)
    assert gap == {"V": set(frames[40:45])}
    pinned, free, left_out = pin_groups(groups, base, {i: {"a"} for i in frames}, slots)
    placed = {i for gs in pinned.values() for g in gs for i in g.images}
    assert not free and not left_out and placed == set(frames)  # the gap frames wait on the train side
    assert {i for g in pinned["test"] for i in g.images} == set(frames[45:])


def test_new_frames_of_a_cut_video_follow_the_nearest_segment():
    frames, base = _cut_video()
    base.slot_of.pop("f10")
    base.slot_of.pop("f79")
    slots, gap = cut_slots({"V": frames}, base)
    assert slots["f10"] == "train" and slots["f79"] == "test" and gap == {"V": set(frames[40:45])}
    assert cut_slots({"W": frames[:40]}, base) == ({}, {})  # a whole video (one part) is not cut
    assert cut_slots({"V": frames[:38] + frames[50:]}, _cut_video()[1]) == ({}, {"V": set()})  # nothing new


def test_a_version_from_a_cut_video_keeps_the_gap_out(tmp_path):
    pdir, project = video_case(tmp_path)  # 2 fps: a gap of 1 s = 2 frames, shrunk in this short clip
    v1 = plan(pdir, project, gap_seconds=1.0)
    DatasetStore(pdir).create(v1)
    gap_v1 = {i for i in Manifest(pdir).load() if i.startswith("f") and i not in part_of(v1)}
    assert gap_v1
    for lock in (True, False):
        p = plan(pdir, project, gap_seconds=1.0, base_version=1, lock_test=lock)
        where = part_of(p)
        assert not gap_v1 & set(where)  # the gap of version 1 stays out
        assert all(where[i] == part for i, part in part_of(v1).items())
        (video,) = p.videos
        assert video["split"] and video["gap"] == p.stats["gap"] >= len(gap_v1)
        reach = round(video["gap_seconds"] * 2)  # the gap used, in frames
        protected = [k for k in range(50) if where.get(f"f{k:02d}") in ("val", "test")]
        for k in range(50):  # no train frame within the gap of a val/test frame
            if where.get(f"f{k:02d}") == "train":
                assert reach >= 1 and all(abs(k - m) > reach for m in protected)
