"""Groups the person defines: a folder of the original names or a CSV image -> group (#976)."""

import pytest
from dataset_cases import assert_whole, balanced, build, part_of, plan

from activelabel.core.errors import CodedError
from activelabel.datasets.group_csv import MAX_EXAMPLES
from activelabel.datasets.named_groups import folder_of, group_leaks, match_csv, named_bonds
from activelabel.images.manifest import ImageRecord


def _three_per_group(n=60):
    """``n`` images, three per group: group ``g<k>`` holds images ``3k..3k+2``."""
    spec = balanced(n)
    groups = {i: f"g{k // 3:02d}" for k, i in enumerate(spec)}
    return spec, groups


def _record(image_id, name, aliases=()):
    return ImageRecord(image_id, name, f"images/{image_id}.png", 8, 8, 1, "t", aliases=list(aliases))


def _members(groups):
    out: dict[str, list[str]] = {}
    for i, g in groups.items():
        out.setdefault(g, []).append(i)
    return list(out.values())


def test_csv_matches_by_path_case_alias_and_bare_file_name():
    records = [
        _record("1", "a/One.jpg"),
        _record("2", "b/two.jpg", aliases=["old/second.jpg"]),
        _record("3", "c/three.jpg"),
        _record("4", "d/three.jpg"),
    ]
    pairs = {
        "./a/one.jpg": "p",
        r"old\second.jpg": "q",
        "three.jpg": "r",
        "nowhere.jpg": "s",
        "x/two.jpg": "t",
    }
    group_of, unknown = match_csv(pairs, records)
    assert group_of == {"1": "p", "2": "q", "3": "r", "4": "r"}
    assert unknown == ["nowhere.jpg", "x/two.jpg"]  # a name with a folder must match its whole path


def test_folder_of_takes_the_first_folders():
    assert folder_of("a/b/c/x.jpg", 1) == "a"
    assert folder_of("a/b/c/x.jpg", 2) == "a/b"
    assert folder_of("a/x.jpg", 3) == "a"
    assert folder_of("x.jpg", 1) == ""


def test_named_bonds_warn_about_images_without_a_group_and_unknown_names():
    records = {"1": _record("1", "a/x.jpg"), "2": _record("2", "y.jpg"), "3": _record("3", "b/z.jpg")}
    bonds, warnings = named_bonds("folder", records, ["1", "2", "3"], 1, {})
    assert bonds == [("1", "folder:a"), ("3", "folder:b")]
    assert warnings == [{"code": "group_folder_missing", "images": 1}]
    names = {f"missing{k}.jpg": "g" for k in range(MAX_EXAMPLES + 5)} | {"a/x.jpg": "g1"}
    bonds, warnings = named_bonds("csv", records, ["1", "2"], 1, names)
    assert bonds == [("1", "csv:g1")]
    assert warnings[0] == {"code": "group_csv_missing", "images": 1}
    assert warnings[1]["code"] == "group_csv_unknown" and warnings[1]["count"] == MAX_EXAMPLES + 5
    assert len(warnings[1]["examples"]) == MAX_EXAMPLES
    assert named_bonds("task", records, ["1"], 1, {}) == ([], [])


def test_group_leaks_list_the_groups_in_more_than_one_part():
    bonds = [("1", "csv:g"), ("2", "csv:g"), ("3", "csv:h"), ("4", "csv:h"), ("5", "csv:k")]
    where = {"1": "train", "2": "test", "3": "val", "4": "val"}
    assert group_leaks(bonds, where) == {"count": 1, "examples": [{"group": "g", "parts": ["test", "train"]}]}


@pytest.mark.parametrize("kfold", [None, 4])
def test_no_csv_group_appears_in_two_parts(tmp_path, kfold):
    spec, groups = _three_per_group()
    pdir, project = build(tmp_path, spec)
    text = "image,group\n" + "".join(f"{i}.png,{g}\n" for i, g in groups.items())
    split = {"train": 70, "val": 20, "test": 10} if kfold is None else {"test": 20}
    p = plan(pdir, project, group_by="csv", group_csv=text, kfold=kfold, split=split)
    where = part_of(p) | {i: f"fold{n}" for n, f in enumerate(p.folds or []) for i in f}
    assert_whole(_members(groups), where)
    assert p.groups == 20 and p.leaks["groups"] == {"count": 0, "examples": []}
    assert p.options.as_dict()["group_csv"]["i000.png"] == "g00"
    assert not [w for w in p.warnings if w["code"].startswith("group_csv")]


def test_no_folder_group_appears_in_two_parts(tmp_path):
    spec, groups = _three_per_group()
    names = {i: f"{g}/sub{k % 2}/{i}.jpg" for k, (i, g) in enumerate(groups.items())}
    pdir, project = build(tmp_path, spec, names=names)
    p = plan(pdir, project, group_by="folder")
    assert_whole(_members(groups), part_of(p))
    assert p.groups == 20
    deeper = plan(pdir, project, group_by="folder", folder_level=2)
    assert deeper.groups == 40  # each folder has two sub-folders
    assert all(w["cause"] == "folder" for w in p.warnings if w["code"] == "group_too_big")


def test_csv_names_that_do_not_exist_warn_without_failing(tmp_path):
    spec, groups = _three_per_group()
    pdir, project = build(tmp_path, spec)
    rows = [f"{i}.png;{g}" for i, g in list(groups.items())[:30]] + ["ghost.png;g99"]
    p = plan(pdir, project, group_by="csv", group_csv="\n".join(rows))
    found = {w["code"]: w for w in p.warnings}
    assert found["group_csv_unknown"]["examples"] == ["ghost.png"]
    assert found["group_csv_missing"]["images"] == 30
    assert sum(len(v) for v in p.parts.values()) == 60


def test_the_new_modes_refuse_too_few_groups(tmp_path):
    spec = balanced(30)
    pdir, project = build(tmp_path, spec, names={i: f"{'ab'[k % 2]}/{i}.jpg" for k, i in enumerate(spec)})
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, group_by="folder")
    assert caught.value.code == "split_too_few_groups"
    with pytest.raises(CodedError) as folds:
        plan(pdir, project, group_by="csv", group_csv="".join(f"{i}.jpg,one\n" for i in spec), kfold=2)
    assert folds.value.code == "kfold_too_few_groups"
