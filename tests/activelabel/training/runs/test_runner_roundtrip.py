"""runner"""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
from runner_roundtrip_cases import (  # noqa: F401  (pytest fixtures)
    det,
    make_scene,
    new_version,
    post_labels,
    remove_class,
    seg,
    tag_truth,
    tags_bytes,
)

from activelabel.preannotate import run as preannotate


def test_version_summary_signals_that_labels_changed_since(tmp_path: Path) -> None:
    scene = make_scene(tmp_path, "classification")
    post_labels(scene, "a.xml", tags_bytes(tag_truth()))
    new_version(scene)
    before = scene.client.get(f"/api/projects/{scene.pid}/datasets").json()["versions"][0]
    post_labels(scene, "b.xml", tags_bytes({**tag_truth(), 0: "bird"}))
    after = scene.client.get(f"/api/projects/{scene.pid}/datasets").json()["versions"][0]
    detail = scene.client.get(f"/api/projects/{scene.pid}/datasets/1").json()
    words = ("stale", "changed", "outdated", "drift", "modified")
    flags = {k for k in {*after, *detail} if any(w in k for w in words)}
    assert flags or after != before, "nothing in the version summary says the labels changed since"


def test_old_version_cannot_start_a_run_after_a_class_was_removed(tmp_path: Path) -> None:
    scene = make_scene(tmp_path, "classification")
    post_labels(scene, "a.xml", tags_bytes(tag_truth()))
    v1 = new_version(scene)
    remove_class(scene, ["dog", "bird"])
    reply = scene.client.post(f"/api/projects/{scene.pid}/runs", json={"dataset": v1, "model": "resnet18"})
    assert reply.status_code == 400 and reply.json()["code"] == "dataset_classes_removed", reply.text


def test_ring_orientation_and_closure_do_not_change_the_mask(det: Any, seg: Any) -> None:
    clockwise = [[0.1, 0.1], [0.6, 0.1], [0.6, 0.7], [0.1, 0.7]]
    counter = clockwise[::-1]
    closed = [*clockwise, clockwise[0]]
    base = det.polygon_mask([clockwise], 80, 40)
    assert base.sum() > 500
    for ring in (counter, closed, [*counter, counter[0]]):
        assert (det.polygon_mask([ring], 80, 40) == base).all()
        want = np.array(seg.rasterize_mask([{"label": 0, "polygons": [clockwise]}], 80, 40, ["a"]))
        got = np.array(seg.rasterize_mask([{"label": 0, "polygons": [ring]}], 80, 40, ["a"]))
        assert (got == want).all()


def test_polygon_with_two_rings_fills_both_and_a_nested_ring_is_not_a_hole(det: Any, seg: Any) -> None:
    outer = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]
    inner = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]
    far = [[0.92, 0.92], [0.99, 0.92], [0.99, 0.99], [0.92, 0.99]]
    mask = det.polygon_mask([outer, far], 100, 100)
    assert mask[95, 95] == 1 and mask[50, 50] == 1
    assert det.polygon_mask([outer, inner], 100, 100)[50, 50] == 1  # documented: rings are not holes
    classes = seg.rasterize_mask([{"label": 0, "polygons": [outer, inner]}], 100, 100, ["a"])
    assert classes.getpixel((50, 50)) == 1


@pytest.mark.parametrize("side", [5, 10, 32])
def test_mask_to_polygon_to_training_mask_is_the_same_mask(det: Any, seg: Any, side: int) -> None:
    """#879: a mask made into a polygon (SAM, models) comes back pixel for pixel in both training workers."""
    mask = np.zeros((60, 70), dtype=bool)
    mask[7 : 7 + side, 9 : 9 + side] = True
    rings = preannotate.mask_polygons(mask, min_region=0)
    assert (det.polygon_mask(rings, 70, 60) == mask).all()
    classes = np.array(seg.rasterize_mask([{"label": 0, "polygons": rings}], 70, 60, ["a"]))
    assert (classes == mask).all()


def test_hidden_keypoint_with_coordinates_is_zeroed_and_occluded_is_kept(det: Any) -> None:
    item = {
        "path": "x",
        "objects": [
            {
                "label": 0,
                "bbox": [0.1, 0.1, 0.5, 0.5],
                "keypoints": [[0.5, 0.5, 0.0], [0.25, 0.5, 1.0], [0.75, 0.5, 2.0]],
            }
        ],
    }
    points = det.build_target(item, 80, 40, "keypoints", 3)["keypoints"][0]
    assert points.tolist() == [[0.0, 0.0, 0.0], [20.0, 20.0, 1.0], [60.0, 20.0, 2.0]]
