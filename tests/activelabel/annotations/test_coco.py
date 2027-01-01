import json
import math

import pytest
from ann_helpers import make_manifest, write

from activelabel.annotations import detect_format, parse
from activelabel.labels.model import task_of
from activelabel.labels.tasks import Task


@pytest.fixture
def env(tmp_path):
    manifest = make_manifest(tmp_path / "p", ["a.png", "b.png", "sub/c.png"])
    recs = {r.name: r for r in manifest.all()}
    return tmp_path / "files", manifest.all(), recs


def test_annotations_of_an_image_the_file_does_not_list_are_reported(env):
    folder, images, recs = env
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [
            {"image_id": 1, "category_id": 1, "bbox": [10, 5, 20, 10]},
            {"image_id": 99, "category_id": 1, "bbox": [10, 5, 20, 10]},
        ],
    }
    path = write(folder, "c.json", json.dumps(data))
    res = parse([path], "coco", images)
    problem = next(p for p in res.problems if p.code == "unknown_image_id")
    assert (problem.level, problem.count, problem.examples) == ("warning", 1, ["image 99"])
    assert len(res.labels[recs["a.png"].id]) == 1


def test_coco_detection_polygon_rle(env):
    folder, images, recs = env
    data = {
        "images": [
            {"id": 1, "file_name": "a.png", "width": 100, "height": 50},
            {"id": 2, "file_name": "b.png", "width": 100, "height": 50},
        ],
        "categories": [{"id": 1, "name": "cat"}, {"id": 2, "name": "dog"}],
        "annotations": [
            {"image_id": 1, "category_id": 1, "bbox": [10, 5, 20, 10]},
            {
                "image_id": 1,
                "category_id": 2,
                "bbox": [0, 0, 10, 10],
                "segmentation": [[0, 0, 10, 0, 10, 10, 0, 10]],
            },
            {
                "image_id": 2,
                "category_id": 1,
                "bbox": [0, 0, 50, 25],
                "segmentation": {"counts": "x", "size": [50, 100]},
            },
            {"image_id": 2, "category_id": 9, "bbox": [0, 0, 5, 5]},
        ],
    }
    path = write(folder, "inst.json", data)
    assert detect_format([path]) == "coco"
    res = parse([path], "coco", images)
    assert res.classes == ["cat", "dog"]
    first = res.labels[recs["a.png"].id]
    assert first[0].bbox == pytest.approx([0.1, 0.1, 0.2, 0.2])
    assert first[1].polygons is not None and first[1].bbox == pytest.approx([0, 0, 0.1, 0.2])
    second = res.labels[recs["b.png"].id]
    assert len(second) == 1 and second[0].polygons is None
    codes = {p.code for p in res.problems}
    assert {"rle_bbox_only", "unknown_class_id"} <= codes
    assert task_of(res.all_labels()) is Task.SEGMENTATION


def test_an_uncompressed_rle_mask_comes_back_as_rings_and_holes(env):
    """#2385: the run-length ActiveLabel and CVAT write for a mask is read, holes included."""
    folder, images, recs = env
    mask = [[False] * 10 for _ in range(5)]
    for row in range(1, 4):
        for col in range(1, 9):
            mask[row][col] = (row, col) != (2, 4)  # an object with a one-pixel hole
    flat = [mask[row][col] for col in range(10) for row in range(5)]  # column by column
    counts, value, run = [], False, 0
    for pixel in flat:
        if pixel != value:
            counts.append(run)
            value, run = pixel, 0
        run += 1
    counts.append(run)
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 10, "height": 5}],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [
            {"image_id": 1, "category_id": 1, "segmentation": {"counts": counts, "size": [5, 10]}},
            {
                "image_id": 1,
                "category_id": 1,
                "bbox": [0, 0, 2, 2],
                "segmentation": {"counts": [3], "size": [5, 10]},
            },
        ],
    }
    res = parse([write(folder, "rle.json", data)], "coco", images)
    first, second = res.labels[recs["a.png"].id]
    assert first.polygons == [[[0.1, 0.2], [0.1, 0.8], [0.9, 0.8], [0.9, 0.2]]]
    assert first.holes == [[[0.4, 0.4], [0.4, 0.6], [0.5, 0.6], [0.5, 0.4]]]
    assert first.bbox == pytest.approx([0.1, 0.2, 0.8, 0.6])
    assert second.polygons is None and second.bbox == pytest.approx([0, 0, 0.2, 0.4])  # runs that do not fit
    assert "rle_bbox_only" in {p.code for p in res.problems}


def test_coco_keypoints_and_size_mismatch(env):
    folder, images, recs = env
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 200, "height": 100}],
        "categories": [{"id": 1, "name": "person", "keypoints": ["nose", "eye", "ear"]}],
        "annotations": [
            {
                "image_id": 1,
                "category_id": 1,
                "bbox": [20, 10, 100, 50],
                "keypoints": [100, 50, 2, 0, 0, 0, 40, 20, 1],
            }
        ],
    }
    res = parse([write(folder, "k.json", data)], "coco", images)
    lb = res.labels[recs["a.png"].id][0]
    assert lb.keypoints == [[0.5, 0.5, 2.0], [0.0, 0.0, 0.0], [0.2, 0.2, 1.0]]  # scaled by the file size
    assert lb.bbox == pytest.approx([0.1, 0.1, 0.5, 0.5])
    assert task_of(res.all_labels()) is Task.KEYPOINTS
    assert "size_mismatch" in {p.code for p in res.problems}
    data["categories"][0]["keypoints"] = ["nose", "eye"]
    res = parse([write(folder, "k2.json", data)], "coco", images)
    assert "keypoint_count_mismatch" in {p.code for p in res.problems}


def test_coco_invalid_file(env):
    folder, images, _ = env
    res = parse([write(folder, "bad.json", "{not json")], "coco", images)
    assert res.problems[0].code == "invalid_file" and res.problems[0].level == "error"


def test_coco_damaged_geometry_is_reported_never_imported_as_is(env):
    """#620: NaN or infinite numbers, boxes outside the image or without area, polygons with too few points
    and unknown classes are each counted in the report; what is kept is inside the image and finite."""
    folder, images, recs = env
    text = """{"images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50},
                {"id": 2, "file_name": "b.png", "width": 100, "height": 50}],
     "categories": [{"id": 1, "name": "cat"}],
     "annotations": [
      {"image_id": 1, "category_id": 1, "bbox": [NaN, 5, 20, 10]},
      {"image_id": 1, "category_id": 1, "bbox": [80, 40, 100, 100]},
      {"image_id": 1, "category_id": 1, "bbox": [5, 5, 0, 10]},
      {"image_id": 2, "category_id": 1, "bbox": [0, 0, 10, 10], "segmentation": [[0, 0, 10, 0]]},
      {"image_id": 2, "category_id": 1, "bbox": [0, 0, 10, 10], "segmentation": [[0, 0, NaN, 0, 10, 10]]},
      {"image_id": 2, "category_id": 1, "bbox": [-Infinity, 0, 5, 5]},
      {"image_id": 2, "category_id": 7, "bbox": [0, 0, 5, 5]}]}"""
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "damaged.json"
    path.write_text(text, encoding="utf-8")
    res = parse([path], "coco", images)
    counts = {p.code: p.count for p in res.problems}
    assert counts["invalid_annotation"] == 3  # NaN box, NaN polygon point, infinite box
    assert counts["box_clipped"] == 1 and counts["box_degenerate"] == 1
    assert counts["polygon_too_few_points"] == 1 and counts["unknown_class_id"] == 1
    kept = [lb for items in res.labels.values() for lb in items]
    for lb in kept:
        assert all(math.isfinite(v) and 0 <= v <= 1 for v in lb.bbox)
        assert all(math.isfinite(v) for ring in lb.polygons or [] for point in ring for v in point)
    assert len(res.labels[recs["a.png"].id]) == 1  # only the clipped box


def test_a_coco_polygon_entirely_outside_the_image_makes_no_label(env):
    """It is counted in the report as a box outside is, never kept as a polygon without area (#4376)."""
    folder, images, recs = env
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [{"image_id": 1, "category_id": 1, "segmentation": [[200, 60, 300, 60, 300, 90]]}],
    }
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "outside.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    res = parse([path], "coco", images)
    assert res.labels.get(recs["a.png"].id, []) == []
    assert [p.code for p in res.problems] == ["polygon_outside"]


def _pose_file(folder, category):
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "person", **category}],
        "annotations": [{"image_id": 1, "category_id": 1, "keypoints": [10, 10, 2, 20, 20, 2, 30, 30, 2]}],
    }
    return write(folder, "pose.json", data)


def test_coco_category_gives_the_point_names_and_the_skeleton_zero_based(env):
    folder, images, _ = env
    path = _pose_file(
        folder, {"keypoints": ["nose", "left_eye", "right_eye"], "skeleton": [[1, 2], [1, 3], [3, 9]]}
    )
    res = parse([path], "coco", images)
    assert res.keypoint_names == ["nose", "left_eye", "right_eye"]
    assert res.keypoint_skeleton == [[0, 1], [0, 2]]  # the line to a point the category lacks is left out
    assert res.keypoint_flip_pairs is None  # COCO has no pairs: the importer infers them from the names
    assert res.as_dict()["keypoint_names"] == ["nose", "left_eye", "right_eye"]


def test_coco_without_point_names_leaves_the_schema_empty(env):
    folder, images, _ = env
    res = parse([_pose_file(folder, {})], "coco", images)
    assert res.keypoint_names == [] and res.keypoint_skeleton == []


def _coco_with_attributes():
    return {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "car"}, {"id": 2, "name": "dog"}],
        "annotations": [
            {
                "image_id": 1,
                "category_id": 1,
                "bbox": [10, 5, 20, 10],
                "attributes": {
                    "occluded": False,
                    "rotation": 0.0,
                    "color": "red",
                    "parked": True,
                    "weight": 2,
                },
            },
            {"image_id": 1, "category_id": 1, "bbox": [0, 0, 5, 5], "attributes": {"occluded": True}},
            {"image_id": 1, "category_id": 2, "bbox": [0, 0, 9, 9], "attributes": {"color": "tan"}},
        ],
    }


def test_coco_attribute_values_leave_out_the_cvat_extras(env):
    folder, images, recs = env
    res = parse([write(folder, "inst.json", _coco_with_attributes())], "coco", images)
    car, bare, dog = res.labels[recs["a.png"].id]
    assert car.attributes == {"color": "red", "parked": True, "weight": 2.0}
    assert isinstance(car.attributes["weight"], float)
    assert bare.attributes is None and dog.attributes == {"color": "tan"}


def test_coco_attributes_are_inferred_from_the_values(env):
    folder, images, recs = env
    res = parse([write(folder, "inst.json", _coco_with_attributes())], "coco", images)
    by_name = {a["name"]: a for a in res.attributes}
    assert {n: a["type"] for n, a in by_name.items()} == {
        "color": "text",
        "parked": "bool",
        "weight": "number",
    }
    assert by_name["color"]["classes"] == ["car", "dog"] and by_name["parked"]["classes"] == ["car"]


def test_a_coco_file_without_attributes_or_with_a_reserved_name_has_none(env):
    folder, images, recs = env
    data = _coco_with_attributes()
    data["annotations"] = [
        {
            "image_id": 1,
            "category_id": 1,
            "bbox": [10, 5, 20, 10],
            "attributes": {"label": "x", "bad name": 1},
        },
        {"image_id": 1, "category_id": 2, "bbox": [0, 0, 9, 9]},
    ]
    res = parse([write(folder, "inst.json", data)], "coco", images)
    assert res.attributes == []


def test_a_crowd_region_is_not_imported_as_an_object_and_the_report_counts_it(env):
    """#4312: an ``iscrowd`` region covers many objects; COCO's own evaluation ignores it."""
    folder, images, recs = env
    data = {
        "images": [{"id": 1, "file_name": "a.png", "width": 100, "height": 50}],
        "categories": [{"id": 1, "name": "person"}],
        "annotations": [
            {"image_id": 1, "category_id": 1, "bbox": [10, 5, 20, 10], "iscrowd": 0},
            {
                "image_id": 1,
                "category_id": 1,
                "bbox": [0, 0, 90, 40],
                "iscrowd": 1,
                "segmentation": {"counts": "abc", "size": [50, 100]},
            },
        ],
    }
    res = parse([write(folder, "crowd.json", json.dumps(data))], "coco", images)
    assert len(res.labels[recs["a.png"].id]) == 1
    problem = next(p for p in res.problems if p.code == "crowd_skipped")
    assert (problem.level, problem.count, problem.examples) == ("warning", 1, ["a.png"])
    assert "rle_bbox_only" not in {p.code for p in res.problems}
