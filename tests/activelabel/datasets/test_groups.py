"""Groups of images that stay in one part."""

from collections import Counter

import pytest
from dataset_cases import assert_whole, balanced, build, part_of, plan, save_map, tasks_of

from activelabel.core.errors import CodedError
from activelabel.core.storage import write_json
from activelabel.datasets.groups import group_bonds, map_groups
from activelabel.images.curation_record import curation_path


def test_near_duplicates_never_split_transitively(tmp_path):
    pdir, project = build(tmp_path, balanced(60))
    write_json(
        curation_path(pdir),
        {"duplicate_of": {"i001": "i000", "i002": "i001", "i010": "i009", "i020": "i099"}},
    )
    for seed in range(5):
        p = plan(pdir, project, seed=seed)
        where = part_of(p)
        assert len({where[i] for i in ("i000", "i001", "i002")}) == 1
        assert where["i009"] == where["i010"]
        assert p.duplicates_analysed
        assert not [w for w in p.warnings if w["code"] == "no_curation"]
    other_dir, other = build(tmp_path / "x", balanced(20))
    assert any(w["code"] == "no_curation" for w in plan(other_dir, other).warnings)


def test_group_warning_names_its_real_cause(tmp_path):
    pdir, project = build(tmp_path / "one", {"a1": ["a"], "a2": ["b"]})
    assert not [w for w in plan(pdir, project).warnings if w["code"] == "group_too_big"]  # no group at all
    spec = {f"i{k:02d}": ["a"] for k in range(20)}
    pdir, project = build(tmp_path / "dups", spec)
    write_json(curation_path(pdir), {"duplicate_of": {f"i{k:02d}": "i00" for k in range(1, 17)}})
    found = [w for w in plan(pdir, project).warnings if w["code"] == "group_too_big"]
    assert found and {w["cause"] for w in found} == {"duplicates"}  # not a video: no video in this project
    videos = {f"i{k:02d}": "v1" for k in range(17)}
    pdir, project = build(tmp_path / "vid", spec, videos=videos)
    found = [w for w in plan(pdir, project, videos="whole").warnings if w["code"] == "group_too_big"]
    assert found and {w["cause"] for w in found} == {"video"}


@pytest.mark.parametrize("seed", [0, 1, 2])
def test_group_by_task_keeps_each_task_in_one_part_and_balances_the_classes(tmp_path, seed):
    chunks = tasks_of(20)
    pdir, project = build(tmp_path, balanced(), tasks=chunks)
    p = plan(pdir, project, group_by="task", seed=seed)
    assert_whole(chunks, part_of(p))
    for name in ("train", "val", "test"):
        assert set(p.stats[name]["objects"]) == {"a", "b", "c", "rare"}, name
    assert p.sizes() == {"train": 70, "val": 20, "test": 10}  # 20 equal tasks reach the shares exactly
    assert p.options.as_dict()["group_by"] == "task"


def test_group_by_task_with_kfold_keeps_each_task_in_one_fold(tmp_path):
    chunks = tasks_of(12)
    pdir, project = build(tmp_path, balanced(), tasks=chunks)
    p = plan(pdir, project, group_by="task", kfold=4, split={"train": 0, "val": 0, "test": 25})
    where = part_of(p) | {i: f"fold{n}" for n, f in enumerate(p.folds) for i in f}
    assert_whole(chunks, where)
    assert all(p.folds) and p.parts["test"]


def test_group_by_task_with_too_few_tasks_is_refused_with_a_code(tmp_path):
    pdir, project = build(tmp_path, balanced(), tasks=tasks_of(2))
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, group_by="task")
    assert caught.value.code == "split_too_few_groups"
    assert caught.value.params == {"groups": 2, "parts": 3, "count": 2}
    plan(pdir, project, group_by="task", split={"train": 50, "val": 50, "test": 0})  # two parts: fine
    with pytest.raises(CodedError) as folds:
        plan(pdir, project, group_by="task", kfold=3, split={"train": 0, "val": 0, "test": 0})
    assert folds.value.code == "kfold_too_few_groups"


def test_group_by_cluster_keeps_each_map_group_in_one_part(tmp_path):
    pdir, project = build(tmp_path, balanced())
    groups = {i: n % 10 for n, i in enumerate(balanced())}
    save_map(pdir, groups)
    p = plan(pdir, project, group_by="cluster")
    assert_whole([[i for i, g in groups.items() if g == k] for k in range(10)], part_of(p))
    assert p.map_groups == 10 and p.preview()["map_groups"] == 10
    big = [w for w in p.warnings if w["code"] == "group_too_big"]
    assert all(w["cause"] == "cluster" for w in big)


def test_cluster_bonds_take_the_majority_group_of_a_video_and_skip_images_off_the_map():
    video_of = {"f1": "v", "f2": "v", "f3": "v", "x": "", "y": ""}
    groups = {"f1": 2, "f2": 2, "f3": 5, "x": 5}
    bonds = group_bonds("cluster", [], ["f1", "f2", "f3", "x", "y"], video_of, groups)
    assert bonds == [("f1", "cluster:2"), ("f2", "cluster:2"), ("f3", "cluster:2"), ("x", "cluster:5")]
    task = type("T", (), {"id": 4, "images": ["x", "zz"]})()
    assert group_bonds("task", [task], ["x", "y"], video_of, groups) == [("x", "task:4")]
    assert group_bonds("none", [task], ["x"], video_of, groups) == []


def test_map_groups_leave_out_noise_and_are_empty_without_a_map(tmp_path):
    assert map_groups(tmp_path) == {}
    save_map(tmp_path, {"a": 0, "b": -1})
    assert map_groups(tmp_path) == {"a": 0}


def test_balance_map_spreads_every_map_group_over_the_parts(tmp_path):
    spec = {f"i{k:03d}": ["a"] for k in range(100)}  # one class: only the map tells the scenes apart
    pdir, project = build(tmp_path, spec)
    groups = {i: (0 if n < 80 else 1) for n, i in enumerate(spec)}  # a scene of 20 images
    save_map(pdir, groups)
    where = part_of(plan(pdir, project, balance_map=True))
    assert Counter(where[i] for i, g in groups.items() if g == 1) == {"train": 14, "val": 4, "test": 2}
    off = dict(groups)
    off.pop("i000")
    save_map(pdir, off)
    assert {"code": "map_incomplete", "images": 1} in plan(pdir, project, balance_map=True).warnings
