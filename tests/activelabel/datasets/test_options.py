"""Parsing and validating the options of a split."""

import pytest
from dataset_cases import balanced, build, plan

from activelabel.core.errors import CodedError
from activelabel.datasets.options import MAX_SEED, parse_options


def test_options_validation():
    ok = parse_options({"split": {"train": 60, "val": 20, "test": 20}, "seed": 7}, [1])
    assert ok.split == {"train": 60, "val": 20, "test": 20} and ok.seed == 7 and ok.kfold is None
    for bad in (
        {"split": {"train": 60, "val": 20, "test": 10}},
        {"split": {"train": 0, "val": 50, "test": 50}},
        {"split": {"train": 70.5, "val": 19.5, "test": 10}},
        {"split": {"train": True, "val": 20, "test": 10}},
        {"split": {"train": 70, "val": 20, "test": 10, "x": 0}},
        {"kfold": 1},
        {"kfold": 11},
        {"seed": "a"},
        {"tasks": [9]},
        {"background": "yes"},
    ):
        with pytest.raises(ValueError):
            parse_options(bad, [1])
    kf = parse_options({"kfold": 5, "split": {"train": 0, "val": 0, "test": 10}}, [1])
    assert kf.kfold == 5  # val ignored with K-fold: percentages need not add up


def test_zero_parts(tmp_path):
    pdir, project = build(tmp_path, balanced())
    p = plan(pdir, project, split={"train": 80, "val": 0, "test": 20})
    assert p.sizes() == {"train": 80, "val": 0, "test": 20}
    assert not [w for w in p.warnings if w.get("part") == "val"]


def test_video_options_validation():
    for bad in (
        {"videos": "x"},
        {"gap_seconds": -1},
        {"gap_seconds": "1"},
        {"gap_seconds": True},
        {"gap_seconds": 1e9},
    ):
        with pytest.raises(ValueError):
            parse_options(bad, [1])
    ok = parse_options({"videos": "whole", "gap_seconds": 0}, [1])
    assert (ok.videos, ok.gap_seconds) == ("whole", 0.0)
    assert parse_options({}, [1]).videos == "auto" and parse_options({}, [1]).gap_seconds == 0.5


def _code(options, tasks=(1,)):
    """The code of the error ``parse_options`` raises for ``options``."""
    with pytest.raises(CodedError) as caught:
        parse_options(options, list(tasks))
    return caught.value.code


def test_split_errors_carry_a_code():
    code = _code

    assert code({"split": {"train": 60, "val": 20, "test": 10}}) == "split_sum"
    assert code({"split": {"train": 0, "val": 50, "test": 50}}) == "split_train_empty"
    assert code({"split": {"train": 70.5, "val": 19.5, "test": 10}}) == "not_whole_number"
    assert code({"split": {"train": 70, "val": 20, "test": 10, "x": 0}}) == "split_unknown_part"
    assert code({"kfold": 11}) == "kfold_range"
    assert code({"tasks": [9]}) == "task_not_found"
    assert code({"gap_seconds": -1}) == "gap_range" and code({"videos": "x"}) == "videos_mode"


def test_a_split_that_leaves_parts_out_names_them():
    with pytest.raises(CodedError) as info:
        parse_options({"split": {"train": 100}}, [1])
    assert info.value.code == "split_incomplete" and info.value.params["parts"] == ["val", "test"]
    assert parse_options({"split": {"train": 70, "val": 20}}, [1]).split["test"] == 10  # still adds up to 100
    assert (
        parse_options({"kfold": 3, "split": {"test": 10}}, [1]).kfold == 3
    )  # K-fold needs only the test part


def test_the_seed_stays_in_a_range_every_generator_takes():
    assert parse_options({"seed": 0}, [1]).seed == 0
    assert parse_options({"seed": MAX_SEED}, [1]).seed == MAX_SEED
    for bad in (-1, MAX_SEED + 1, 10**30):
        with pytest.raises(CodedError) as info:
            parse_options({"seed": bad}, [1])
        assert info.value.code == "seed_range" and info.value.params["max"] == MAX_SEED


def test_kfold_test_share_has_the_same_limit_as_the_interface():
    """#636 item 9: the server refuses what the dialog refuses (test above 90 % with K-fold)."""
    assert parse_options({"kfold": 5, "split": {"test": 90}}, []).split["test"] == 90
    with pytest.raises(CodedError) as info:
        parse_options({"kfold": 5, "split": {"test": 95}}, [])
    assert info.value.code == "kfold_test_too_big" and info.value.params == {"max": 90}


def test_grouping_options_validation():
    ok = parse_options({"group_by": "task", "balance_map": False}, [1])
    assert (ok.group_by, ok.balance_map) == ("task", False)
    assert ok.as_dict()["group_by"] == "task" and ok.as_dict()["balance_map"] is False
    assert parse_options({}, [1]).group_by == "none"
    for bad, code in (
        ({"group_by": "map"}, "group_by_mode"),
        ({"group_by": "folder", "folder_level": 0}, "folder_level_range"),
        ({"group_by": "csv"}, "group_csv_required"),
        ({"group_by": "csv", "group_csv": "image,group\n"}, "group_csv_empty"),
        ({"balance_map": "yes"}, "balance_map_not_bool"),
        ({"group_by": "cluster", "balance_map": True}, "balance_map_with_cluster"),
    ):
        with pytest.raises(CodedError) as caught:
            parse_options(bad, [1])
        assert caught.value.code == code


def test_the_map_options_without_a_map_are_refused_with_a_code(tmp_path):
    pdir, project = build(tmp_path, balanced())
    for options in ({"group_by": "cluster"}, {"balance_map": True}):
        with pytest.raises(CodedError) as caught:
            plan(pdir, project, **options)
        assert caught.value.code == "split_no_map"
    assert plan(pdir, project).map_groups == 0


def test_base_version_options_are_checked():
    ok = parse_options(
        {"split": {"train": 60, "val": 20, "test": 20}, "base_version": 2, "lock_test": False}, [1]
    )
    assert ok.base_version == 2 and ok.lock_test is False
    for bad, code in (
        ({"base_version": 0}, "base_version_range"),
        ({"lock_test": "yes"}, "lock_test_not_bool"),
    ):
        with pytest.raises(CodedError) as wrong:
            parse_options({"split": {"train": 60, "val": 20, "test": 20}, **bad}, [1])
        assert wrong.value.code == code


def test_the_pairs_of_a_saved_csv_have_the_same_row_limit(monkeypatch):
    monkeypatch.setattr("activelabel.datasets.group_csv.MAX_CSV_ROWS", 2)
    with pytest.raises(CodedError) as caught:
        parse_options({"group_by": "csv", "group_csv": {"a": "1", "b": "2", "c": "3"}}, [])
    assert caught.value.code == "group_csv_too_big"
