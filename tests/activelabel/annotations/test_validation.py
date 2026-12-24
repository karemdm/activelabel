import io
import json

import pytest
from ann_helpers import make_project

from activelabel.annotations import load_staged, parse, stage, validate
from activelabel.annotations.models import ParseResult
from activelabel.labels.model import Label


def coco_file(task="seg"):
    ann = {"image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25]}
    if task == "seg":
        ann["segmentation"] = [[0, 0, 50, 0, 50, 25, 0, 25]]
    if task == "pose":
        ann["keypoints"] = [10, 10, 2, 20, 20, 2]
    data = {
        "images": [
            {"id": 1, "file_name": "a.png", "width": 100, "height": 50},
            {"id": 2, "file_name": "b.png", "width": 100, "height": 50},
        ],
        "categories": [{"id": 1, "name": "Cat"}],
        "annotations": [ann, {**ann, "image_id": 2}],
    }
    return ("labels.json", io.BytesIO(json.dumps(data).encode()))


@pytest.fixture
def proj(tmp_path):
    return make_project(tmp_path, ["a.png", "b.png", "c.png"], task="detection", classes=["cat"])


def test_validate_matching_task_and_report(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("det")])
    files = load_staged(store.dir(project.id), token)
    report = validate(parse(files, "coco", manifest.all()), project)
    assert report.task_matches and report.options == ["import", "discard"] and report.can_import
    assert report.counts["images_matched"] == 2 and report.counts["images_without_labels"] == 1
    assert report.counts["labels_per_class"] == {"Cat": 2} and report.classes_new == []
    json.dumps(report.as_dict())


def test_validate_mismatch_options(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("seg")])
    report = validate(parse(load_staged(store.dir(project.id), token), "coco", manifest.all()), project)
    assert report.inferred_task == "segmentation" and not report.task_matches
    assert report.options == ["convert_and_import", "change_task_and_import", "discard"]
    store.update(project.id, task="classification")
    report = validate(
        parse(load_staged(store.dir(project.id), token), "coco", manifest.all()), store.get(project.id)
    )
    assert report.options == ["change_task_and_import", "discard"]  # no detection to classification


def test_validate_problems_block_import(proj):
    store, project, manifest = proj
    bad = ("x.json", io.BytesIO(b"{broken"))
    token = stage(store.dir(project.id), [bad])
    report = validate(parse(load_staged(store.dir(project.id), token), "coco", manifest.all()), project)
    assert not report.can_import and report.options == ["discard"]
    assert {p.code for p in report.problems} >= {"invalid_file", "no_images_matched"}
    assert all(len(p.examples) <= 5 for p in report.problems)


def test_nothing_matched_is_one_problem_not_two(proj):
    store, project, manifest = proj
    data = {
        "images": [{"id": 1, "file_name": "nope.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "Cat"}],
        "annotations": [{"image_id": 1, "category_id": 1, "bbox": [0, 0, 10, 10]}],
    }
    token = stage(store.dir(project.id), [("labels.json", io.BytesIO(json.dumps(data).encode()))])
    report = validate(parse(load_staged(store.dir(project.id), token), "coco", manifest.all()), project)
    codes = [p.code for p in report.problems]
    assert codes.count("no_images_matched") == 1 and "unmatched_entries" not in codes
    assert report.unmatched["count"] == 1


def test_regression_values_are_matched_and_bad_values_reported_once(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="regression", classes=["age"])
    csv_file = ("v.csv", io.BytesIO(b"image,age\na.png,3\nb.png,oops\n"))
    files = load_staged(store.dir(project.id), stage(store.dir(project.id), [csv_file]))
    report = validate(parse(files, "regression", manifest.all()), project)
    assert report.inferred_task == "regression" and report.task_matches and report.can_import
    assert [p.code for p in report.problems] == ["value_invalid"]
    assert report.counts["labels_per_class"] == {"age": 1} and report.classes_new == []


def test_regression_repeated_target_is_a_warning(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression", classes=["age"])
    labels = {manifest.all()[0].id: [Label("age", value=1.0), Label("age", value=2.0)]}
    result = ParseResult("regression", labels, ["age"], ["v.json"], 1)
    report = validate(result, project)
    found = next(p for p in report.problems if p.code == "repeated_target")
    assert found.level == "warning" and found.count == 1


def test_poses_are_checked_against_the_named_points_of_the_project(tmp_path):
    """#992: the check compared the poses with each other only, so a file of 4 points showed no problem."""
    store, project, manifest = make_project(tmp_path, ["a.png"], task="keypoints", classes=["cat"])
    named = store.update(project.id, keypoint_names=["a", "b", "c"])
    pose = Label("cat", bbox=[0, 0, 0.5, 0.5], keypoints=[[0.1 * k, 0.2, 2] for k in range(4)])
    result = ParseResult("coco", {manifest.all()[0].id: [pose]}, ["cat"], ["pose.json"], 1)
    found = next(p for p in validate(result, named).problems if p.code == "keypoints_schema_mismatch")
    assert found.level == "warning" and found.count == 1
    assert not [p for p in validate(result, project).problems if p.code.startswith("keypoints_")]


def regression_result(manifest, targets):
    labels = {manifest.all()[0].id: [Label(t, value=1.0) for t in targets]}
    return ParseResult("regression", labels, list(targets), ["v.csv"], 1)


def test_regression_unknown_target_is_a_coded_problem_and_not_a_found_class(tmp_path):
    """#1032: a target the project lacks was listed in ``classes_found`` as if it were a class."""
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression", classes=["age"])
    report = validate(regression_result(manifest, ["age", "height"]), project)
    found = next(p for p in report.problems if p.code == "target_unknown")
    assert found.level == "warning" and found.count == 1 and found.examples == ["height"]
    assert report.classes_found == ["age"] and report.classes_new == []
    assert report.can_import and report.targets_unknown == {"height": 1}


def test_regression_report_counts_targets_and_gives_the_range_of_each(tmp_path):
    """#2356: the problem counted values (x3), not targets; the scale of each target could not be checked."""
    store, project, manifest = make_project(tmp_path, ["a.png", "b.png"], task="regression", classes=["age"])
    first, second = (r.id for r in manifest.all())
    labels = {
        first: [Label("age", value=3.0), Label("peso", value=70.5), Label("altura", value=1.7)],
        second: [Label("age", value=9.0), Label("peso", value=62.0), Label("altura", value=1.5)],
    }
    result = ParseResult("regression", labels, ["age", "peso", "altura"], ["v.csv"], 2)
    report = validate(result, project)
    problem = next(p for p in report.problems if p.code == "target_unknown")
    assert problem.count == 2 and problem.examples == ["peso", "altura"]
    assert report.targets_found == {
        "age": {"values": 2, "min": 3.0, "max": 9.0},
        "peso": {"values": 2, "min": 62.0, "max": 70.5},
        "altura": {"values": 2, "min": 1.5, "max": 1.7},
    }


def test_regression_targets_are_free_while_the_project_has_none(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression")
    report = validate(regression_result(manifest, ["age", "height"]), project)
    assert not [p for p in report.problems if p.code == "target_unknown"]
    assert report.classes_found == ["age", "height"]


def test_regression_target_known_ignoring_case_is_not_reported(tmp_path):
    store, project, manifest = make_project(tmp_path, ["a.png"], task="regression", classes=["Age"])
    report = validate(regression_result(manifest, ["age"]), project)
    assert not [p for p in report.problems if p.code == "target_unknown"]
    assert report.classes_found == ["age"]


MIXED_CVAT = """<annotations><image id="0" name="a.png" width="100" height="50">
  <box label="cat" xtl="10" ytl="5" xbr="30" ybr="15"/>
  <polygon label="cat" points="0,0;50,0;50,25"/>
  <polygon label="cat" points="1,1;40,1;40,20"/>
  <points label="cat" points="10,10;20,20" occluded="0"/>
</image></annotations>"""


def validate_mixed(proj, task):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [("a.xml", io.BytesIO(MIXED_CVAT.encode()))])
    project = store.update(project.id, task=task)
    files = load_staged(store.dir(project.id), token)
    return validate(parse(files, "cvat", manifest.all()), project)


@pytest.mark.parametrize(
    ("task", "ignored"),
    [
        ("detection", {"polygons": 2, "keypoints": 1}),
        ("segmentation", {"box": 1, "keypoints": 1}),
    ],
)
def test_mixed_shapes_follow_the_project_task_and_report_the_rest(proj, task, ignored):
    """#1032: a CVAT file with boxes, polygons and points was always inferred as keypoints."""
    report = validate_mixed(proj, task)
    assert report.inferred_task == task and report.task_matches and report.options[0] == "import"
    assert report.shapes_ignored == ignored
    found = next(p for p in report.problems if p.code == "shapes_ignored")
    assert found.count == sum(ignored.values())
    assert sorted(found.examples) == sorted(f"{k}: {n}" for k, n in ignored.items())
    assert not [p for p in report.problems if p.code == "no_geometry"]


def test_mixed_shapes_of_a_keypoints_project_are_labels_without_the_shape(proj):
    report = validate_mixed(proj, "keypoints")
    assert report.inferred_task == "keypoints" and report.shapes_ignored == {}
    assert next(p for p in report.problems if p.code == "no_geometry").count == 3


def test_mixed_shapes_keep_the_richest_task_when_the_project_fits_none(proj):
    report = validate_mixed(proj, "classification")
    assert report.inferred_task == "keypoints" and report.shapes_ignored == {}


def test_a_file_of_one_shape_kind_is_no_mix(proj):
    store, project, manifest = proj
    token = stage(store.dir(project.id), [coco_file("seg")])
    report = validate(parse(load_staged(store.dir(project.id), token), "coco", manifest.all()), project)
    assert report.shapes_ignored == {} and not [p for p in report.problems if p.code == "shapes_ignored"]


def test_class_folders_that_matched_nothing_say_so_and_not_that_the_names_differ(tmp_path):
    """#1685: folders sent to a detection project said "no annotation matches an image"."""
    store, project, manifest = make_project(tmp_path, ["a.png"], task="detection", classes=["cat"])
    report = validate(ParseResult("folders", {}, [], [], 0), project)
    assert report.problems[0].code == "no_class_folders" and report.problems[0].level == "error"
    assert "no_images_matched" not in {p.code for p in report.problems}


def _coco_with(proj, categories, annotations):
    store, project, manifest = proj
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": categories,
        "annotations": annotations,
    }
    token = stage(store.dir(project.id), [("labels.json", io.BytesIO(json.dumps(data).encode()))])
    result = parse(load_staged(store.dir(project.id), token), "coco", manifest.all())
    return validate(result, project, {r.id: r.name for r in manifest.all()})


def test_validate_warns_of_the_objects_a_file_repeats_for_one_image(proj):
    """#2517: the same class and box twice in one image is reported, with the file name as example."""
    ann = {"image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25]}
    report = _coco_with(proj, [{"id": 1, "name": "cat"}], [ann, ann, {**ann, "bbox": [50, 25, 20, 20]}])
    found = next(p for p in report.problems if p.code == "duplicate_objects")
    assert (found.level, found.count, found.examples) == ("warning", 1, ["a.png \u00b7 cat"])
    assert report.can_import
    clean = _coco_with(proj, [{"id": 1, "name": "cat"}], [ann, {**ann, "bbox": [50, 25, 20, 20]}])
    assert not any(p.code == "duplicate_objects" for p in clean.problems)


def test_validate_says_which_classes_join_one_of_the_project_by_case(proj):
    """#2517: person -> Person is not new, and the report names the class it joins."""
    store, project, manifest = proj
    project.classes = ["Person", "cat"]
    ann = {"image_id": 1, "category_id": 1, "bbox": [0, 0, 50, 25]}
    report = _coco_with(proj, [{"id": 1, "name": "person"}, {"id": 2, "name": "cat"}], [ann])
    assert report.classes_merged == {"person": "Person"} and report.classes_new == []
    assert report.as_dict()["classes_merged"] == {"person": "Person"}
