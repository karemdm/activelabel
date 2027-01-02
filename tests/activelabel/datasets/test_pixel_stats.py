"""Tests of the pixels of each class of a segmentation split (#978), on synthetic polygons."""

from types import SimpleNamespace

import numpy
import pytest
from dataset_cases import build_with, codes, plan

from activelabel.datasets.pixel_stats import (
    COVER_BINS,
    TINY_PIXELS,
    box_window,
    fill_window,
    image_counts,
    object_pixels,
    part_figures,
    pixel_stats,
    pixel_warnings,
    slots_of,
)
from activelabel.labels.model import Label


def square(x0, y0, x1, y1, size=100):
    return [[x0 / size, y0 / size], [x1 / size, y0 / size], [x1 / size, y1 / size], [x0 / size, y1 / size]]


def obj(name, *rings, bbox=None):
    return Label(label=name, bbox=bbox, polygons=list(rings) or None)


def sized(width=100, height=100):
    return SimpleNamespace(width=width, height=height)


def reference_fill(rings, width, height):
    """The rule of the training (``common.fill_rings``), re-stated on the whole image."""
    mask = numpy.zeros((height, width), dtype=bool)
    for ring in rings:
        points = numpy.clip(numpy.asarray(ring, dtype=float), 0.0, 1.0) * (width, height)
        x0, y0 = points[:, 0], points[:, 1]
        x1, y1 = numpy.roll(x0, -1), numpy.roll(y0, -1)
        rows = numpy.arange(height) + 0.5
        crosses = (y0[None, :] <= rows[:, None]) != (y1[None, :] <= rows[:, None])
        row, edge = numpy.nonzero(crosses)
        at = x0[edge] + (rows[row] - y0[edge]) * (x1[edge] - x0[edge]) / (y1[edge] - y0[edge])
        flips = numpy.zeros((height, width + 1), dtype=numpy.int64)
        numpy.add.at(flips, (row, numpy.clip(numpy.ceil(at - 0.5), 0, width).astype(int)), 1)
        mask |= numpy.cumsum(flips, axis=1)[:, :width] % 2 == 1
    return mask


def test_slots_of_parts_and_folds():
    parts = {"train": ["a"], "val": ["b"], "test": ["c"]}
    assert slots_of(parts, None) == parts
    assert list(slots_of(parts, [["a"], ["b"]])) == ["fold0", "fold1", "test"]


def test_square_on_pixel_edges_fills_ten_by_ten():
    x0, y0, mask = fill_window([square(50, 50, 60, 60)], 100, 100)
    assert (x0, y0, int(mask.sum())) == (50, 50, 100)


@pytest.mark.parametrize(
    "rings",
    [
        [[[0.1, 0.1], [0.83, 0.27], [0.42, 0.91]]],
        [[[0.05, 0.6], [0.5, 0.05], [0.95, 0.6], [0.5, 0.95], [0.5, 0.5]]],
        [square(10.3, 12.7, 40.2, 33.9), square(60, 60, 99.6, 120)],
    ],
)
def test_window_matches_the_training_rule(rings):
    x0, y0, mask = fill_window(rings, 100, 80)
    whole = numpy.zeros((80, 100), dtype=bool)
    whole[y0 : y0 + mask.shape[0], x0 : x0 + mask.shape[1]] = mask
    assert numpy.array_equal(whole, reference_fill(rings, 100, 80))


def test_rings_under_three_points_fill_nothing():
    assert fill_window([[[0.1, 0.1], [0.2, 0.2]]], 10, 10)[2].size == 0


def test_box_window_rounds_as_the_training():
    x0, y0, mask = box_window([0.1, 0.2, 0.3, 0.1], 100, 100)
    assert (x0, y0, mask.shape) == (10, 20, (10, 30))


def test_object_without_geometry_has_no_pixels():
    assert object_pixels(obj("a"), 10, 10) is None
    assert object_pixels(obj("a", bbox=[0, 0, 0.5, 0.5]), 10, 10)[2].sum() == 25


def test_later_object_paints_over_and_tiny_regions_are_counted():
    tiny: dict[str, int] = {}
    objects = [
        obj("a", square(0, 0, 50, 50)),
        obj("b", square(25, 25, 75, 75)),
        obj("b", square(90, 90, 93, 93)),
    ]
    counts = image_counts(objects, 100, 100, tiny)
    assert counts == {"a": 2500 - 625, "b": 2500 + 9, "": 10000 - 2500 - 2500 + 625 - 9}
    assert tiny == {"b": 1}


def test_image_without_objects_is_background():
    assert image_counts([], 4, 5, {}) == {"": 20}


def test_part_figures_shares_and_coverage():
    labels = {"x": [obj("a", square(0, 0, 100, 50))], "y": []}
    sizes = {"x": sized(), "y": sized(), "z": sized(0, 0)}
    out = part_figures(["x", "y", "z", "w"], labels, sizes, {})
    assert out["images"] == 2 and out["pixels"] == 20000
    assert out["background"] == pytest.approx(0.75) and out["classes"] == {"a": pytest.approx(0.25)}
    assert out["cover"][0] == 1 and out["cover"][COVER_BINS // 2] == 1


def test_full_cover_goes_to_the_last_bin():
    out = part_figures(["x"], {"x": [obj("a", square(0, 0, 100, 100))]}, {"x": sized()}, {})
    assert out["cover"][-1] == 1


def test_empty_part_has_no_shares():
    assert part_figures([], {}, {}, {})["background"] is None


def test_pixel_stats_and_background_warning():
    labels = {"x": [obj("a", square(0, 0, 2, 2))], "y": [obj("new", square(0, 0, 50, 100))]}
    report = pixel_stats({"train": ["x"], "test": ["y"]}, labels, {"x": sized(), "y": sized()}, ["a"])
    assert (
        report["classes"] == ["a", "new"] and report["tiny"] == {"a": 1} and report["tiny_px"] == TINY_PIXELS
    )
    assert report["background"] == pytest.approx((9996 + 5000) / 20000)
    assert len(report["edges"]) == COVER_BINS + 1
    assert pixel_warnings(report) == []
    heavy = pixel_stats({"train": ["x"]}, labels, {"x": sized()}, ["a"])
    assert pixel_warnings(heavy) == [{"code": "background_heavy", "share": 0.9996}]
    assert pixel_warnings(pixel_stats({}, {}, {}, [])) == []


def test_a_segmentation_plan_has_the_pixel_stats_and_warns_on_background(tmp_path):
    half = {f"i{k:02d}": [obj("a", square(0, 0, 1, 0.5, size=1))] for k in range(12)}
    pdir, project = build_with(tmp_path, "segmentation", half)
    p = plan(pdir, project)
    report = p.stats["pixels"]
    assert set(report["parts"]) == {"train", "val", "test"} and report["background"] == pytest.approx(0.5)
    assert "background_heavy" not in codes(p)
    dot = {f"i{k:02d}": [obj("a", square(0, 0, 0.1, 0.1, size=1))] for k in range(12)}
    pdir, project = build_with(tmp_path / "dot", "segmentation", dot)
    p = plan(pdir, project, kfold=3)
    assert set(p.stats["pixels"]["parts"]) == {"fold0", "fold1", "fold2", "test"}
    assert "background_heavy" in codes(p) and p.stats["pixels"]["tiny"] == {"a": 12}


def test_object_pixels_take_the_holes_out_like_the_training():
    plain = object_pixels(Label("a", polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]]), 10, 10)
    holed = object_pixels(
        Label(
            "a",
            polygons=[[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]],
            holes=[[[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]],
        ),
        10,
        10,
    )
    assert plain[:2] == holed[:2] == (1, 1)
    assert int(plain[2].sum()) - int(holed[2].sum()) == 4
    assert (
        fill_window([[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]], 10, 10, [[[0.4, 0.4], [0.5, 0.5]]])[
            2
        ].sum()
        == plain[2].sum()
    )


def _square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``(a, a)`` to ``(b, b)``."""
    return [[a, a], [b, a], [b, b], [a, b]]


def test_an_island_painted_in_a_hole_stays_filled():
    """#4488: a ring inside a hole (as the Brush saves it) is not cut by the hole."""
    outer, hole, island = (_square(a / 10, b / 10) for a, b in ((1, 9), (3, 7), (4, 6)))
    x0, y0, mask = fill_window([outer, island], 10, 10, [hole])
    assert (x0, y0, int(mask.sum())) == (1, 1, 64 - 16 + 4)
    assert mask[3:5, 3:5].all()  # the island (pixels 4-5 of the image) is full
    assert not mask[2, 2] and mask[0, 0]  # the hole around it stays empty, the ring around the hole full
    assert int(fill_window([outer], 10, 10, [hole])[2].sum()) == 48  # no island: the hole alone


def test_an_island_keeps_the_hole_inside_it_and_the_island_in_that_hole_stays():
    """#4513: each ring loses the holes that do not hold it, so nested islands and holes come back."""
    outer, hole, island, inner_hole, inner = (
        _square(a / 20, b / 20) for a, b in ((0, 20), (2, 18), (4, 16), (6, 14), (8, 12))
    )
    _, _, mask = fill_window([outer, island, inner], 20, 20, [hole, inner_hole])
    expected = numpy.zeros((20, 20), dtype=bool)
    expected[0:20, 0:20], expected[2:18, 2:18], expected[4:16, 4:16] = True, False, True
    expected[6:14, 6:14], expected[8:12, 8:12] = False, True
    assert (mask == expected).all()
