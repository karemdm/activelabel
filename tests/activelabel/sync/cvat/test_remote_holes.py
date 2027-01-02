"""Polygons with holes against a fake CVAT: sent as masks, read back with their holes (#1663)."""

from pathlib import Path

import numpy
import pytest
from cvat_roundtrip_cases import H, W, first_push, local, make_env, set_local, shapes, sync

from activelabel.exporting.coco import coco_document
from activelabel.exporting.masks import cvat_mask_rings
from activelabel.labels.model import Label
from activelabel.labels.tasks import Task

OUTER = [[0.5, 0.1], [0.9, 0.5], [0.5, 0.9], [0.1, 0.5]]
HOLE = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]


def _holed() -> Label:
    return Label("cat", bbox=[0.1, 0.1, 0.8, 0.8], polygons=[OUTER], holes=[HOLE])


def test_a_polygon_with_holes_is_sent_as_a_mask_and_stays_as_drawn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [_holed()]})
    first_push(env)
    (mask,) = shapes(env, 0)
    assert mask["type"] == "mask"
    plan, _ = sync(env)
    assert (plan["pull"], plan["push"]) == (0, 0)  # traced again along its pixels, it has not moved
    (kept,) = local(env, 0)
    assert kept.polygons == [OUTER] and kept.holes == [HOLE]


def test_a_mask_edited_in_cvat_comes_back_with_its_holes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [_holed()]})
    first_push(env)
    (mask,) = shapes(env, 0)
    runs, box = mask["points"][:-4], mask["points"][-4:]
    env.server.edit_shape(env.tid, mask["id"], points=[*runs, box[0] - 10, box[1], box[2] - 10, box[3]])
    plan, _ = sync(env)
    assert plan["pull"] == 1
    (back,) = local(env, 0)
    assert back.holes and len(back.holes) == 1
    assert min(p[0] for p in back.holes[0]) == pytest.approx(0.4 - 10 / W, abs=1e-6)
    assert back.bbox[0] == pytest.approx(0.1 - 10 / W, abs=1 / W)


def test_removing_the_holes_sends_a_polygon_again(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [_holed()]})
    first_push(env)
    set_local(env, 0, [Label("cat", bbox=[0.1, 0.1, 0.8, 0.8], polygons=[OUTER])])
    sync(env)
    assert [s["type"] for s in shapes(env, 0)] == ["polygon"]
    assert H > 0


def _square(a: float, b: float) -> list[list[float]]:
    """A square ring from ``(a, a)`` to ``(b, b)``."""
    return [[a, a], [b, a], [b, b], [a, b]]


def test_an_island_painted_in_a_hole_reaches_cvat_and_the_coco_export(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4488: the annotator keeps a Brush island as a ring inside a hole that does not go round it."""
    rings, hole = [_square(0.1, 0.9), _square(0.4, 0.6)], _square(0.3, 0.7)
    painted = Label("cat", bbox=[0.1, 0.1, 0.8, 0.8], polygons=rings, holes=[hole])
    env = make_env(tmp_path, monkeypatch, Task.SEGMENTATION, labels={0: [painted]})
    first_push(env)
    (mask,) = shapes(env, 0)
    assert mask["type"] == "mask"
    plan, _ = sync(env)
    assert (plan["pull"], plan["push"]) == (0, 0)
    polygons, holes = cvat_mask_rings([float(p) for p in mask["points"]], W, H)
    back = Label("cat", polygons=polygons, holes=holes)
    (annotation,) = coco_document(Task.SEGMENTATION, [("a.jpg", W, H, [back])], ["cat"])["annotations"]
    counts, (rows, cols) = annotation["segmentation"]["counts"], annotation["segmentation"]["size"]
    flat = numpy.repeat(numpy.arange(len(counts)) % 2 == 1, counts)
    coco = flat.reshape((cols, rows)).T
    assert coco[40:60, 80:120].all()  # the island, full
    assert not coco[30:40, 60:140].any() and coco[10:30, 20:180].all()
    assert int(coco.sum()) == annotation["area"] == 160 * 80 - 80 * 40 + 40 * 20
