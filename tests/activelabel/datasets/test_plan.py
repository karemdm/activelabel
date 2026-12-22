"""The plan of a split: statistics, warnings and regression strata."""

from collections import Counter

from dataset_cases import balanced, build, build_values, plan

from activelabel.datasets.plan import regression_strata, value_bins
from activelabel.images.manifest import Manifest
from activelabel.labels.model import Label, load_annotations, save_annotations


def test_warnings(tmp_path):
    spec = {f"i{k:02d}": ["a"] for k in range(12)} | {"r1": ["rare"]}
    videos = {f"i{k:02d}": "v" for k in range(10)}
    pdir, project = build(tmp_path, spec, videos=videos)
    codes = {(w["code"], w.get("part")) for w in plan(pdir, project, videos="whole").warnings}
    assert ("few_images", "test") in codes
    assert ("class_missing", "val") in codes or ("class_missing", "test") in codes
    missing = [w for w in plan(pdir, project, videos="whole").warnings if w["code"] == "class_missing"]
    rare = [w for w in missing if w["class"] == "rare"]
    assert rare and all(w["available"] == 1 and w["avoidable"] is False for w in rare)  # 1 image, 3 parts
    assert all(w["avoidable"] for w in missing if w["class"] == "a")  # 12 images could fill 3 parts
    assert ("group_too_big", "val") in codes  # only where the big group moved the proportions
    assert any(c == "ratio_drift" for c, _ in codes)
    clean_dir, clean = build(tmp_path / "z", balanced())
    assert [w["code"] for w in plan(clean_dir, clean).warnings] == ["no_curation"]


def test_a_missing_class_with_enough_images_is_marked_avoidable(tmp_path):
    spec = {f"i{k:02d}": ["a"] for k in range(30)} | {f"r{k}": ["rare"] for k in range(3)}
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project, split={"train": 90, "val": 5, "test": 5}, seed=1)
    for w in p.warnings:
        if w["code"] == "class_missing":
            assert w["available"] == 3 and w["avoidable"] is True


def test_a_class_in_fewer_groups_than_parts_is_not_avoidable(tmp_path):
    """#1935: 12 images of "b" in 2 whole videos cannot fill 3 parts: a group never splits, any seed."""
    spec = {f"a{k:02d}": ["a"] for k in range(30)} | {f"b{k:02d}": ["b"] for k in range(12)}
    videos = {f"b{k:02d}": f"v{k % 2}" for k in range(12)}
    pdir, project = build(tmp_path, spec, videos=videos)
    for seed in (1, 2, 3):
        warnings = plan(pdir, project, videos="whole", seed=seed).warnings
        b = [w for w in warnings if w["code"] == "class_missing" and w["class"] == "b"]
        assert b and all(w["available"] == 12 and w["groups"] == 2 and w["parts"] == 3 for w in b)
        assert all(w["avoidable"] is False for w in b)


def test_rare_class_missing_from_a_part_is_warned(tmp_path):
    spec = {f"i{k:03d}": ["a"] for k in range(60)} | {f"r{k}": ["rare"] for k in range(2)}
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project)
    missing = {(w["part"], w["class"]) for w in p.warnings if w["code"] == "class_missing"}
    absent = {part for part in ("train", "val", "test") if "rare" not in p.stats[part]["objects"]}
    assert absent and missing == {(part, "rare") for part in absent}


def test_a_class_of_the_project_without_any_label_is_warned(tmp_path):
    """The project declares a, b, c and rare; a split that has none of "c" and "rare" says so (#636)."""
    pdir, project = build(tmp_path, {f"i{n:03d}": ["a" if n % 2 else "b"] for n in range(30)})
    found = [w for w in plan(pdir, project).warnings if w["code"] == "classes_unused"]
    assert found == [{"code": "classes_unused", "classes": ["c", "rare"]}]


def test_value_bins_are_quantiles_and_equal_values_share_one():
    values = {f"i{k}": float(k) for k in range(50)}
    bins = value_bins(values)
    assert Counter(bins.values()) == {0: 10, 1: 10, 2: 10, 3: 10, 4: 10}
    assert bins["i0"] == 0 and bins["i49"] == 4
    assert Counter(value_bins({f"i{k}": float(k) for k in range(20)}).values()) == {0: 10, 1: 10}
    assert set(value_bins({f"i{k}": 1.0 for k in range(30)}).values()) == {0}  # equal values: one bin
    three = {f"i{k}": float(k % 3) for k in range(60)}
    assert sorted(set(value_bins(three).values())) == [0, 1, 2]  # three distinct values: three bins
    assert set(value_bins({"a": 1.0, "b": 2.0}).values()) == {0}  # too few values for two bins


def test_regression_strata_use_the_first_target_with_values_and_warn_on_a_constant_one():
    labels = {f"i{k:02d}": [Label("height", value=1.75), Label("age", value=float(k))] for k in range(50)}
    labels["none"] = [Label("height", value=1.75)]  # no age: no stratum
    strata, warnings = regression_strata(labels, ["weight", "age", "height"])
    assert strata["i00"] == {"age #0"} and strata["i49"] == {"age #4"} and strata["none"] == set()
    assert warnings == [{"code": "target_constant", "target": "height", "value": 1.75}]


def test_a_regression_split_spreads_low_and_high_values_over_the_parts(tmp_path):
    pdir, project = build_values(tmp_path, {f"i{k:03d}": {"age": float(k)} for k in range(100)})
    p = plan(pdir, project, split={"train": 60, "val": 20, "test": 20})
    for part in ("val", "test"):
        ages = sorted(int(i[1:]) for i in p.parts[part])
        assert len(ages) == 20 and {a // 20 for a in ages} == {0, 1, 2, 3, 4}, part  # every bin in the part
    assert p.type == "regression" and p.classes == ["age", "height"]
    assert {w["code"] for w in p.warnings} >= {"classes_unused"}  # height has no value
    assert p.labels["i000"] == [{"label": "age", "value": 0.0}]


def test_a_regression_split_leaves_out_images_without_values_and_keeps_one_value_per_target(tmp_path):
    values = {f"i{k:03d}": {"age": float(k)} for k in range(20)}
    values["empty"] = {}
    pdir, project = build_values(tmp_path, values)
    found = load_annotations(pdir)
    found.images["i000"].append(Label("age", value=99.0))  # a second value of the same target
    save_annotations(pdir, found)
    p = plan(pdir, project, kfold=4)
    used = {i for f in p.folds for i in f} | set(p.parts["test"])
    assert "empty" not in used and len(used) == 20
    assert p.labels["i000"] == [{"label": "age", "value": 0.0}]


def test_leaks_between_folds_use_fold_names(tmp_path):
    pdir, project = build(tmp_path, balanced(40))
    Manifest(pdir).update({"i000": {"phash": "0" * 16}, "i020": {"phash": "0" * 16}})
    found = False
    for seed in range(6):
        p = plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 0}, seed=seed)
        where = {i: f"fold{n}" for n, f in enumerate(p.folds) for i in f}
        apart = where.get("i000") != where.get("i020")
        assert p.leaks["pairs"] == int(apart)
        if apart:
            found = True
            assert set(p.leaks["examples"][0]["parts"]) == {where["i000"], where["i020"]}
    assert found
