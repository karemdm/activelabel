import pytest
from ann_helpers import make_manifest

from activelabel.annotations.context import (
    ParseContext,
    bbox_of_points,
    clip_to_image,
    norm_name,
    ring_area,
    stem_parts,
)
from activelabel.labels.model import Label


def test_names_are_normalised():
    assert norm_name("./a" + chr(92) + "b/c.png") == "a/b/c.png"
    assert norm_name("/x/y.png") == "x/y.png"
    assert stem_parts("cat/img.001.png") == ["cat", "img.001"]
    assert stem_parts("") == []


def test_bbox_of_points():
    assert bbox_of_points([[0.1, 0.2], [0.5, 0.6]]) == pytest.approx([0.1, 0.2, 0.4, 0.4])
    assert bbox_of_points([]) is None
    assert bbox_of_points([[0.3, 0.3], [0.3, 0.3]]) is None  # an empty box is no box


def test_context_matches_images_and_collects_classes(tmp_path):
    manifest = make_manifest(tmp_path, ["Ação/a.png", "b.png"])
    ctx = ParseContext("coco", manifest.all())
    rec = ctx.match("ação/A.PNG")  # same name ignoring case, accents kept
    assert rec is not None and rec.name == "Ação/a.png"
    assert ctx.match("missing.png", example="missing.png") is None
    ctx.add_class("Ação")
    ctx.add_class("Ação")
    ctx.add_label(rec, Label("Ação"))
    result = ctx.result()
    assert result.classes == ["Ação"] and result.unmatched_count == 1
    assert result.labels[rec.id][0].label == "Ação"


def test_problems_are_aggregated_by_code(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    ctx.problem("invalid_annotation", "x")
    ctx.problem("invalid_annotation", "y")
    (problem,) = ctx.result().problems
    assert problem.code == "invalid_annotation" and problem.count == 2 and problem.examples == ["x", "y"]


def test_polygon_and_keypoints_outside_the_image_are_clipped_and_reported(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    ring = ctx.ring([(10, 5), (80, 8), (110, 30)], 100, 50, "a.png")  # cut along the border, not squashed
    assert [[round(v, 4) for v in p] for p in ring] == [[1.0, 0.55], [0.1, 0.1], [0.8, 0.16], [1.0, 0.4533]]
    assert ctx.point(-5, 20, 2, 100, 50, "a.png") == [0.0, 0.4, 2.0]
    (problem,) = ctx.result().problems
    assert problem.code == "geometry_clipped" and problem.count == 2


def test_a_polygon_entirely_outside_the_image_is_dropped_and_reported_as_boxes_are(tmp_path):
    """Pixels read as relative values no longer make a polygon without area in the corner (#4376)."""
    ctx = ParseContext("yolo", make_manifest(tmp_path, ["a.png"]).all())
    assert ctx.ring([(100, 100), (300, 100), (300, 250), (100, 250)], 1, 1, "a.png") is None
    assert ctx.ring([(-5, 10), (-1, 10), (-1, 40)], 100, 50, "a.png") is None
    (problem,) = ctx.result().problems
    assert problem.code == "polygon_outside" and problem.count == 2


def test_a_polygon_without_area_is_dropped(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    assert ctx.ring([(10, 10), (20, 20), (30, 30)], 100, 50, "a.png") is None
    assert [p.code for p in ctx.result().problems] == ["polygon_degenerate"]


def test_a_polygon_around_the_image_is_cut_to_the_image(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    ring = ctx.ring([(-10, -10), (110, -10), (110, 60), (-10, 60)], 100, 50, "a.png")
    assert sorted(map(tuple, ring)) == [(0.0, 0.0), (0.0, 1.0), (1.0, 0.0), (1.0, 1.0)]


def test_clip_to_image_keeps_the_part_inside_and_nothing_of_a_ring_outside():
    corner = clip_to_image([[0.5, 0.5], [1.5, 0.5], [0.5, 1.5]])  # no point given twice in a row
    assert corner == [[0.5, 1.0], [0.5, 0.5], [1.0, 0.5], [1.0, 1.0]] and ring_area(corner) == 0.25
    assert clip_to_image([[2.0, 2.0], [3.0, 2.0], [3.0, 3.0]]) == []
    assert ring_area([[0, 0], [1, 0], [1, 1], [0, 1]]) == 1.0


def test_polygon_and_keypoints_inside_the_image_report_nothing(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    ctx.ring([(0, 0), (100, 0), (100, 50)], 100, 50, "a.png")  # on the border is inside
    ctx.point(100, 50, 2, 100, 50, "a.png")
    assert ctx.result().problems == []


def test_declared_and_inferred_attributes_are_merged(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    rec = ctx.match("a.png")
    declared = {"name": "color", "type": "choice", "options": ["red", "blue"], "classes": ["car"]}
    ctx.declare_attributes([declared])
    ctx.declare_attributes([{**declared, "classes": ["van"]}])  # declared again: only gains its class
    ctx.add_label(rec, Label("car", attributes={"color": "red", "weight": 2.0}))
    ctx.add_label(rec, Label("van", attributes={"weight": 3.0, "mint": True}))
    by_name = {a["name"]: a for a in ctx.result().attributes}
    assert list(by_name) == ["color", "weight", "mint"]
    assert by_name["color"]["type"] == "choice" and by_name["color"]["classes"] == ["car", "van"]
    assert by_name["weight"]["type"] == "number" and by_name["weight"]["classes"] == ["car", "van"]
    assert by_name["mint"]["type"] == "bool" and by_name["mint"]["classes"] == ["van"]


def test_a_value_of_a_declared_attribute_is_not_inferred_again(tmp_path):
    ctx = ParseContext("coco", make_manifest(tmp_path, ["a.png"]).all())
    ctx.declare_attributes([{"name": "Color", "type": "choice", "options": ["red"], "classes": []}])
    ctx.add_label(ctx.match("a.png"), Label("car", attributes={"color": "blue"}))
    assert [(a["name"], a["type"]) for a in ctx.result().attributes] == [("Color", "choice")]
