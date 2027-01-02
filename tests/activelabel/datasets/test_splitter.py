"""The split plan: the images placed, the gap of cut videos, the warnings and statistics."""

from functools import partial

import pytest
from dataset_cases import (
    balanced,
    build,
    build_with,
    codes,
    plan,
    video_case,
)

from activelabel.core.errors import CodedError
from activelabel.datasets import splitter
from activelabel.datasets.options import MAX_KFOLD, parse_options
from activelabel.datasets.splitter import SplitStopped, plan_split
from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.in_progress import write_in_progress
from activelabel.labels.model import Label, load_annotations, save_annotations
from activelabel.workspace.projects import ProjectStore


def test_deterministic_and_seed_changes_result(tmp_path):
    pdir, project = build(tmp_path, balanced())
    one, two = plan(pdir, project, seed=1), plan(pdir, project, seed=1)
    assert one.parts == two.parts and one.fingerprint() == two.fingerprint()
    other = plan(pdir, project, seed=2)
    assert other.parts != one.parts and other.fingerprint() != one.fingerprint()


def test_ratios_and_stratification_with_rare_class(tmp_path):
    pdir, project = build(tmp_path, balanced())
    p = plan(pdir, project)
    assert p.sizes() == {"train": 70, "val": 20, "test": 10}
    for name in ("train", "val", "test"):
        assert set(p.stats[name]["objects"]) == {"a", "b", "c", "rare"}, name
    assert p.stats["test"]["objects"]["rare"] == 1 and p.stats["train"]["objects"]["rare"] == 7
    assert not [w for w in p.warnings if w["code"] == "class_missing"]
    assert sorted(i for ids in p.parts.values() for i in ids) == sorted(balanced())


def test_background_off_and_on(tmp_path):
    spec = balanced(40) | {f"bg{k}": [] for k in range(20)}
    pdir, project = build(tmp_path, spec)
    off = plan(pdir, project)
    assert sum(off.sizes().values()) == 40 and all(s["background"] == 0 for s in off.stats.values())
    on = plan(pdir, project, background=True)
    assert sum(on.sizes().values()) == 60
    assert sum(s["background"] for s in on.stats.values()) == 20
    assert all(s["background"] > 0 for s in on.stats.values())
    assert all(abs(on.sizes()[k] - 60 * v / 100) <= 2 for k, v in on.options.split.items())
    assert not [i for i in on.labels if i.startswith("bg")]  # no label copy for background


def test_classification_has_no_background(tmp_path):
    spec = balanced(40) | {f"bg{k}": [] for k in range(10)}
    pdir, project = build(tmp_path, spec, task="classification")
    p = plan(pdir, project, background=True)
    assert sum(p.sizes().values()) == 40 and p.type == "classification"
    assert sum(p.stats["train"]["objects"].values()) == p.sizes()["train"]


def test_detection_objects_counted_and_multi_class(tmp_path):
    spec = {f"i{k:03d}": ["a", "a", "b"] if k % 2 else ["b"] for k in range(40)}
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project)
    assert sum(s["objects"]["a"] for s in p.stats.values()) == 40
    assert sum(s["objects"]["b"] for s in p.stats.values()) == 40


def test_tasks_filter_and_excluded_images(tmp_path):
    ids = list(balanced(40))
    pdir, project = build(tmp_path, balanced(40), tasks=[ids[:20], ids[20:]])
    Manifest(pdir).set_status(ids[:5], "excluded")
    assert sum(plan(pdir, project).sizes().values()) == 35
    second = plan(pdir, project, tasks=[2])
    assert set(ids[20:]) == {i for v in second.parts.values() for i in v}
    Manifest(pdir).set_status(ids[20:], "excluded")
    with pytest.raises(ValueError, match="no images"):
        plan(pdir, project, tasks=[2])


def test_a_project_with_every_image_excluded_says_so_instead_of_nothing_to_split(tmp_path):
    ids = list(balanced(10))
    pdir, project = build(tmp_path, balanced(10))
    Manifest(pdir).set_status(ids[:9], "excluded")
    assert sum(plan(pdir, project).sizes().values()) == 1  # one active image: it still splits
    Manifest(pdir).set_status(ids, "excluded")
    with pytest.raises(ValueError) as caught:
        plan(pdir, project)
    assert (caught.value.code, caught.value.params) == ("all_images_excluded", {"count": 10})


def test_kfold(tmp_path):
    pdir, project = build(tmp_path, balanced())
    p = plan(pdir, project, kfold=5, split={"train": 0, "val": 0, "test": 20})
    assert p.folds is not None and len(p.folds) == 5 and set(p.parts) == {"test"}
    assert p.sizes() == {"test": 20, "folds": [16] * 5}
    seen = [i for f in p.folds for i in f]
    assert len(seen) == len(set(seen)) == 80 and not set(seen) & set(p.parts["test"])
    assert set(seen) | set(p.parts["test"]) == set(balanced())
    for fold in p.stats["folds"]:
        assert set(fold["objects"]) == {"a", "b", "c", "rare"}
    assert p.preview()["sizes"]["folds"] == [16] * 5
    no_test = plan(pdir, project, kfold=4, split={"train": 0, "val": 0, "test": 0})
    assert no_test.parts == {"test": []} and sum(no_test.sizes()["folds"]) == 100
    small_dir, small = build(tmp_path / "y", {"i1": ["a"], "i2": ["a"]})
    with pytest.raises(ValueError, match="folds"):
        plan(small_dir, small, kfold=5)


def test_split_is_deterministic(tmp_path):
    pdir, project = video_case(tmp_path)
    one, two = plan(pdir, project, seed=3), plan(pdir, project, seed=3)
    assert one.parts == two.parts and one.videos == two.videos and one.fingerprint() == two.fingerprint()
    assert one.options.as_dict()["videos"] == "auto" and one.options.as_dict()["gap_seconds"] == 0.5


def test_labels_without_the_task_shape_do_not_count(tmp_path):
    good = {f"g{k:02d}": [Label("a", bbox=[0.1, 0.1, 0.4, 0.4])] for k in range(14)}
    bad = {f"n{k}": [Label("b")] for k in range(3)}  # a class without a box: not a detection label
    pdir, project = build_with(tmp_path, "detection", good | bad)
    p = plan(pdir, project)
    used = {i for ids in p.parts.values() for i in ids}
    assert used == set(good)
    warning = codes(p)["labels_without_geometry"]
    assert warning["count"] == 3 and set(warning["examples"]) <= set(bad)
    assert all("b" not in v["objects"] for v in p.stats.values())  # not in the proportions either


def test_nothing_usable_is_refused_with_a_code(tmp_path):
    pdir, project = build_with(
        tmp_path, "segmentation", {f"i{k}": [Label("a", bbox=[0, 0, 0.5, 0.5])] for k in range(6)}
    )
    with pytest.raises(ValueError) as caught:
        plan(pdir, project)
    assert caught.value.code == "no_usable_labels"
    pdir, project = build_with(tmp_path / "two", "detection", {"x": []})
    with pytest.raises(ValueError) as caught:
        plan(pdir, project)
    assert caught.value.code == "nothing_to_split"


def test_classification_keeps_the_first_class_and_says_so(tmp_path):
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b")] for k in range(14)}
    spec["i00"] = [Label("a"), Label("b")]
    pdir, project = build_with(tmp_path, "classification", spec)
    p = plan(pdir, project)
    assert codes(p)["multiple_classes"]["count"] == 1 and codes(p)["multiple_classes"]["examples"] == ["i00"]
    assert [lb["label"] for lb in p.labels["i00"]] == ["a"]


def _pose(n):
    """The labels of one image: a box with ``n`` keypoints."""
    return [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(n)])]


def test_poses_must_have_the_same_number_of_points(tmp_path):
    spec = {f"p{k:02d}": _pose(3) for k in range(12)} | {"odd1": _pose(2), "odd2": _pose(5)}
    pdir, project = build_with(tmp_path, "keypoints", spec)
    p = plan(pdir, project)
    warning = codes(p)["keypoints_count_mismatch"]
    assert warning["count"] == 2 and warning["expected"] == 3 and set(warning["examples"]) == {"odd1", "odd2"}
    assert not {"odd1", "odd2"} & {i for ids in p.parts.values() for i in ids}


def test_kfold_with_too_few_groups_says_how_many(tmp_path):
    pdir, project = build(tmp_path, {"a": ["a"], "b": ["b"], "c": ["c"]})  # one image goes to the test part
    with pytest.raises(CodedError) as caught:
        plan(pdir, project, kfold=3)
    assert caught.value.code == "kfold_too_few_groups"
    assert caught.value.params == {"groups": 2, "folds": 3, "count": 2}


def test_poses_with_another_number_of_points_than_the_project_names_are_left_out(tmp_path):
    """#992: the split took the most common count of the labels, so 4 points passed in a project of 3."""
    pose = [Label("a", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(4)])]
    pdir, project = build_with(tmp_path, "keypoints", {f"p{k:02d}": list(pose) for k in range(14)})
    named = ProjectStore(pdir.parent).update(project.id, keypoint_names=["a", "b", "c"])
    with pytest.raises(CodedError) as caught:
        plan(pdir, named)
    assert caught.value.code == "no_usable_labels"


def test_images_without_annotation_left_out_are_counted(tmp_path):
    """#1771: the chosen tasks had 40 images, the preview used 24 and did not say why."""
    spec = {f"i{k:02d}": (["a"] if k % 2 else ["b"]) for k in range(12)} | {
        "e1": None,
        "e2": None,
        "e3": None,
    }
    pdir, project = build(tmp_path, spec)
    p = plan(pdir, project)
    assert codes(p)["unlabelled_left_out"] == {"code": "unlabelled_left_out", "images": 3}
    assert (
        codes(plan(pdir, project, background=True))["unlabelled_left_out"]["images"] == 3
    )  # never background


def test_images_marked_without_objects_are_background_and_never_called_unannotated(tmp_path):
    """#2779: the 19 images marked without objects were reported as "unannotated", and the images nobody had
    annotated became background when the switch was on."""
    spec = {f"i{k:02d}": (["a"] if k % 2 else ["b"]) for k in range(12)} | {"e1": [], "e2": []}
    pdir, project = build(tmp_path, spec)
    off = codes(plan(pdir, project))
    assert off["background_left_out"] == {"code": "background_left_out", "images": 2}
    assert "unlabelled_left_out" not in off
    assert "background_left_out" not in codes(plan(pdir, project, background=True))


def test_images_with_suggestions_are_neither_trained_on_nor_background(tmp_path):
    """#1806: a partly reviewed image went to training with its accepted box only; a pre-annotated one became
    a background image."""
    box = [0, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(12)}
    spec["half"] = [Label("a", bbox=box), Label("b", bbox=box, score=0.9, model="m1")]
    spec["pre"] = [Label("a", bbox=box, score=0.9, model="m1")]
    pdir, project = build_with(tmp_path, "detection", spec)
    p = plan(pdir, project, background=True)
    placed = {i for ids in p.parts.values() for i in ids}
    assert not placed & {"half", "pre"} and not set(p.labels) & {"half", "pre"}
    assert codes(p)["unreviewed_left_out"] == {"code": "unreviewed_left_out", "images": 2}


def test_4072_labels_accepted_in_a_batch_stay_out_until_checked_unless_the_project_lets_them_teach(tmp_path):
    box = [0, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(12)}
    spec["batch"] = [Label("a", bbox=box), Label("b", bbox=box, source="accepted_batch")]
    spec["checked"] = [Label("a", bbox=box, source="corrected"), Label("b", bbox=box, source="confirmed")]
    pdir, project = build_with(tmp_path, "detection", spec)
    p = plan(pdir, project)
    placed = {i for ids in p.parts.values() for i in ids}
    assert "batch" not in placed and "batch" not in p.labels and "checked" in placed
    assert codes(p)["batch_left_out"] == {"code": "batch_left_out", "images": 1}  # a line of its own (#4174)
    assert "unreviewed_left_out" not in codes(p)
    project.batch_teaches = True
    taught = plan(pdir, project)
    assert "batch" in {i for ids in taught.parts.values() for i in ids}
    assert "unreviewed_left_out" not in codes(taught) and "batch_left_out" not in codes(taught)


BATCH = "accepted_batch"


def test_4162_labels_accepted_in_a_batch_teach_but_never_measure_a_model(tmp_path):
    """CL #5202: a label accepted in a batch is a model's own guess, so it never goes to val or test."""
    box = [0, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(20)}
    batch = {f"x{k:02d}": [Label("b" if k % 2 else "a", bbox=box, source=BATCH)] for k in range(20)}
    spec |= batch | {"mixed": [Label("a", bbox=box), Label("b", bbox=box, source=BATCH)]}
    pdir, project = build_with(tmp_path, "detection", spec)
    project.batch_teaches = True
    unchecked = set(batch) | {"mixed"}
    p = plan(pdir, project, split={"train": 50, "val": 25, "test": 25})
    assert unchecked <= set(p.parts["train"]) and p.parts["val"] and p.parts["test"]
    folds = plan(pdir, project, kfold=3, split={"train": 0, "val": 0, "test": 25})
    assert folds.parts["test"] and not unchecked & set(folds.parts["test"])
    assert unchecked <= {i for fold in folds.folds for i in fold}


def test_4495_boxes_filled_between_keyframes_go_into_the_version_and_a_box_of_a_person_wins(tmp_path):
    box, moved = [0, 0, 0.5, 0.5], [0.1, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(12)}
    spec["filled"] = [Label("a", bbox=box, track=3, interpolated=True)]
    spec["both"] = [
        Label("a", bbox=box, track=3, interpolated=True),
        Label("a", bbox=moved, track=3),
        Label("b", bbox=box, track=4, interpolated=True),
    ]
    pdir, project = build_with(tmp_path, "detection", spec)
    p = plan(pdir, project)
    assert {"filled", "both"} <= {i for ids in p.parts.values() for i in ids}
    assert [lb.get("interpolated") for lb in p.labels["filled"]] == [True]
    assert [(lb["bbox"], lb.get("track"), lb.get("interpolated")) for lb in p.labels["both"]] == [
        (moved, 3, None),
        (box, 4, True),
    ]


def test_images_in_progress_stay_out_of_the_split_until_complete(tmp_path):
    """#3671: an image with shapes not marked complete in the annotator went to the split and the training."""
    box = [0, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(12)}
    pdir, project = build_with(tmp_path, "detection", spec)
    write_in_progress(pdir, set(), "i00", True)
    write_in_progress(pdir, {"i00"}, "i01", True)
    p = plan(pdir, project, background=True)
    placed = {i for ids in p.parts.values() for i in ids}
    assert not placed & {"i00", "i01"} and len(placed) == 10
    assert codes(p)["in_progress_left_out"] == {"code": "in_progress_left_out", "images": 2}
    assert "unlabelled_left_out" not in codes(p)
    assert "unlabelled_left_out" not in codes(p)


def _stop_after(steps: int, asked: list[int]):
    """A ``stop`` that lets ``steps`` steps through, then stops.

    Args:
        steps: how many times it answers False.
        asked: gets one entry per question.

    Returns:
        The function.
    """
    return lambda: asked.append(1) or len(asked) > steps


def test_a_split_nobody_waits_for_stops_at_its_next_step(tmp_path):
    """A preview the screen gave up does not run to its end on the server (#1951)."""
    pdir, project = build(tmp_path, balanced())
    options = parse_options({}, [])
    for steps in range(3):  # the steps of plan_split that ask
        asked: list[int] = []
        with pytest.raises(SplitStopped):
            plan_split(pdir, project, options, _stop_after(steps, asked))
        assert len(asked) == steps + 1, "stopped at the first step that saw the request gone"
    assert plan_split(pdir, project, options, lambda: False).parts == plan(pdir, project).parts


def _placed_whole(real, *args, enough=None, **kwargs):
    """``assign`` placing every group, as before the count of the groups for K-fold stopped early."""
    return real(*args, **kwargs)


@pytest.mark.parametrize("n", [6, 12, 100])
def test_the_largest_k_is_the_same_when_the_count_of_the_fold_groups_stops_early(tmp_path, monkeypatch, n):
    """The groups left for the folds are counted only up to the most folds (#3274): same parts, same K."""
    pdir, project = build(tmp_path, balanced(n))
    quick = plan(pdir, project)
    monkeypatch.setattr(splitter, "assign", partial(_placed_whole, splitter.assign))
    whole = plan(pdir, project)
    assert quick.parts == whole.parts
    assert quick.max_kfold() == whole.max_kfold() == min(MAX_KFOLD, whole.foldable)


def test_4174_images_accepted_in_a_batch_are_counted_apart_from_the_suggestions_to_review(tmp_path):
    box = [0, 0, 0.5, 0.5]
    spec = {f"i{k:02d}": [Label("a" if k % 2 else "b", bbox=box)] for k in range(12)}
    spec["pre"] = [Label("a", bbox=box, score=0.9, model="m1")]
    spec["batch1"] = [Label("a", bbox=box, source="accepted_batch")]
    spec["batch2"] = [Label("b", bbox=box, source="accepted_batch"), Label("a", bbox=box, source="confirmed")]
    pdir, project = build_with(tmp_path, "detection", spec)
    found = codes(plan(pdir, project))
    assert found["unreviewed_left_out"]["images"] == 1 and found["batch_left_out"]["images"] == 2


def test_4534_an_inherited_validation_image_accepted_in_a_batch_goes_to_training(tmp_path):
    pdir, project = build(tmp_path, balanced(60), tasks=None)
    DatasetStore(pdir).create(plan(pdir, project))
    v1 = DatasetStore(pdir).read(1)
    moved = v1["parts"]["val"][:2]
    annotations = load_annotations(pdir)
    for image_id in moved:
        annotations.images[image_id] = [Label("a", bbox=[0, 0, 0.5, 0.5], source="accepted_batch")]
    save_annotations(pdir, annotations)
    project.batch_teaches = True
    p = plan(pdir, project, base_version=1)
    assert set(moved) <= set(p.parts["train"]), "a model is never measured against a batch guess"
    kept = set(v1["parts"]["val"]) - set(moved)
    assert kept <= set(p.parts["val"])
