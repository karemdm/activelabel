"""spec"""

from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from api_client import make_client, upload
from runner_roundtrip_cases import (  # noqa: F401  (pytest fixtures)
    CLASSES,
    KEYPOINT_NAMES,
    Obj,
    Ring,
    box_truth,
    check_boxes,
    check_instance,
    check_pose,
    check_semantic,
    coco_bytes,
    det,
    edit_boxes,
    edit_pose,
    edit_rings,
    edited,
    freeze_values,
    image_name,
    items_by_index,
    kept,
    load_worker,
    make_scene,
    new_version,
    poly,
    pose_truth,
    post_labels,
    rel_box,
    remove_class,
    ring_truth,
    seg,
    size_of,
    spec_of,
    tag_truth,
    tags_bytes,
)
from sample_images import make_image

from activelabel.datasets.store import DatasetStore
from activelabel.training.catalog.registry import get_model
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.spec import build_spec


def test_classification_edits_reach_the_spec(tmp_path: Path) -> None:
    scene = make_scene(tmp_path, "classification")
    tags = tag_truth()
    post_labels(scene, "a.xml", tags_bytes(tags))
    v1 = new_version(scene)
    assert v1 == 1

    tags = {**tags, 0: "dog", 1: "bird", 9: "dog"}  # class changes and a label added
    del tags[3]  # a label deleted
    post_labels(scene, "b.xml", tags_bytes(tags))
    remove_class(scene, ["dog", "bird"])  # "cat" (index 0) goes: the others shift down
    expected = {k: c for k, c in tags.items() if c != "cat"}
    v2 = new_version(scene)

    spec = spec_of(scene, v2, "resnet18")
    assert spec["classes"] == ["dog", "bird"]
    items = items_by_index(scene, spec)
    assert set(items) == set(expected)  # deleted, removed-class and never-labelled images are not there
    for k, (_, item) in items.items():
        assert item["label"] == spec["classes"].index(expected[k]), f"image {k}"

    old = spec_of(scene, v1, "resnet18")  # version 1 is frozen: old labels, old class order
    assert old["classes"] == CLASSES
    old_items = items_by_index(scene, old)
    assert set(old_items) == set(tag_truth())
    assert all(old_items[k][1]["label"] == CLASSES.index(c) for k, c in tag_truth().items())


def test_classification_case_only_rename_keeps_labels_and_classes(tmp_path: Path) -> None:
    scene = make_scene(tmp_path, "classification")
    post_labels(scene, "a.xml", tags_bytes(tag_truth()))
    reply = scene.client.patch(f"/api/projects/{scene.pid}", json={"classes": ["Cat", "dog", "bird"]})
    assert reply.status_code == 200, reply.text
    version = DatasetStore(scene.project_dir).read(new_version(scene))
    labels = {lb["label"] for items in version["labels"].values() for lb in items}
    assert version["classes"] == ["Cat", "dog", "bird"], version["classes"]  # no second "cat"
    assert labels <= set(version["classes"]), f"labels {labels} are not in the classes"
    spec = spec_of(scene, 1, "resnet18")
    assert len(items_by_index(scene, spec)) == 9  # no image silently dropped


def test_detection_edits_reach_the_boxes_the_worker_trains_on(tmp_path: Path, det: Any) -> None:
    scene = make_scene(tmp_path, "detection")
    first = box_truth()
    post_labels(scene, "a.json", coco_bytes(first, CLASSES))
    v1 = new_version(scene)
    check_boxes(det, scene, spec_of(scene, v1, "fasterrcnn_resnet50_fpn"), first)

    second = edit_boxes(first)
    post_labels(scene, "b.json", coco_bytes(second, CLASSES))
    remove_class(scene, ["dog", "bird"])
    v2 = new_version(scene)
    spec = spec_of(scene, v2, "fasterrcnn_resnet50_fpn")
    assert spec["classes"] == ["dog", "bird"]
    check_boxes(det, scene, spec, kept(second, "cat"))

    old = DatasetStore(scene.project_dir).read(v1)  # frozen: still the first labels, all three classes
    assert old["classes"] == CLASSES
    old_first = old["labels"][scene.ids[0]][0]
    assert old_first["label"] == "cat" and old_first["bbox"] == pytest.approx(rel_box(first[0][0], 64, 48))


def test_yolo_normalised_boxes_reach_the_worker_in_pixels(tmp_path: Path, det: Any) -> None:
    scene = make_scene(tmp_path, "detection")
    truth = box_truth()
    post_labels(scene, "a.json", coco_bytes(truth, CLASSES))
    moved = edited(truth, 1, [Obj("bird", (10, 12, 30, 20))])
    lines = {}
    for k, objects in moved.items():
        width, height = size_of(k)
        lines[k] = "\n".join(
            f"{CLASSES.index(o.cls)} {(o.bbox[0] + o.bbox[2] / 2) / width:.6f} "
            f"{(o.bbox[1] + o.bbox[3] / 2) / height:.6f} {o.bbox[2] / width:.6f} {o.bbox[3] / height:.6f}"
            for o in objects
            if o.bbox
        )
    names = "\n".join(f"  {i}: {c}" for i, c in enumerate(CLASSES))
    reply = scene.client.post(
        f"/api/projects/{scene.pid}/annotations",
        files=[("files", ("data.yaml", f"names:\n{names}\n".encode()))]
        + [("files", (f"labels/{image_name(k)[:-4]}.txt", text.encode())) for k, text in lines.items()],
    )
    assert reply.status_code == 200, reply.text
    token = reply.json()["token"]
    applied = scene.client.post(
        f"/api/projects/{scene.pid}/annotations/{token}/apply", json={"action": "import", "mode": "replace"}
    )
    assert applied.status_code == 200, applied.text
    spec = spec_of(scene, new_version(scene), "fasterrcnn_resnet50_fpn")
    check_boxes(det, scene, spec, moved)


def test_segmentation_edits_reach_masks_and_boxes(tmp_path: Path, det: Any, seg: Any) -> None:
    scene = make_scene(tmp_path, "segmentation")
    first = ring_truth()
    post_labels(scene, "a.json", coco_bytes(first, CLASSES))
    v1 = new_version(scene)
    check_instance(det, scene, spec_of(scene, v1, "maskrcnn_resnet50_fpn"), first)
    check_semantic(seg, scene, spec_of(scene, v1, "deeplabv3_resnet50"), first)

    second = edit_rings(first)
    post_labels(scene, "b.json", coco_bytes(second, CLASSES))
    remove_class(scene, ["dog", "bird"])
    v2 = new_version(scene)
    want = kept(second, "cat")
    instance = spec_of(scene, v2, "maskrcnn_resnet50_fpn")
    semantic = spec_of(scene, v2, "deeplabv3_resnet50")
    assert instance["classes"] == semantic["classes"] == ["dog", "bird"]
    check_instance(det, scene, instance, want)
    check_semantic(seg, scene, semantic, want)


def test_moved_polygon_vertex_changes_the_mask_between_versions(tmp_path: Path, det: Any, seg: Any) -> None:
    scene = make_scene(tmp_path, "segmentation")
    first = ring_truth()
    post_labels(scene, "a.json", coco_bytes(first, CLASSES))
    v1 = new_version(scene)
    post_labels(scene, "b.json", coco_bytes(edit_rings(first), CLASSES))
    v2 = new_version(scene)
    width, height = size_of(1)
    inside_new, inside_old = (28, 27), (28, 9)  # (x, y): only in the moved / only in the original triangle
    for model, kind in (("maskrcnn_resnet50_fpn", "instance"), ("deeplabv3_resnet50", "semantic")):
        masks = []
        for number in (v1, v2):
            spec = spec_of(scene, number, model)
            item = items_by_index(scene, spec)[1][1]
            if kind == "instance":
                masks.append(det.build_target(item, width, height, "instance", 0)["masks"][0] > 0)
            else:
                masks.append(
                    np.array(seg.rasterize_mask(item["objects"], width, height, spec["classes"])) > 0
                )
        old, new = masks
        assert old[inside_old[1], inside_old[0]] and not new[inside_old[1], inside_old[0]], kind
        assert new[inside_new[1], inside_new[0]] and not old[inside_new[1], inside_new[0]], kind


def test_instance_box_agrees_with_polygons_when_the_file_box_disagrees(tmp_path: Path, det: Any) -> None:
    scene = make_scene(tmp_path, "segmentation")
    truth = ring_truth()
    ring: Ring = ((10, 8), (40, 8), (40, 30), (10, 30))
    truth[0] = [poly(ring, bbox=(30, 20, 10, 10))]  # the stored box does not match the polygon
    post_labels(scene, "a.json", coco_bytes(truth, CLASSES))
    spec = spec_of(scene, new_version(scene), "maskrcnn_resnet50_fpn")
    width, height = size_of(0)
    item = items_by_index(scene, spec)[0][1]
    target = det.build_target(item, width, height, "instance", 0)
    ys, xs = np.nonzero(target["masks"][0])
    mask_box = [xs.min(), ys.min(), xs.max() + 1, ys.max() + 1]
    assert target["boxes"][0].tolist() == pytest.approx(mask_box, abs=1.5), (
        "box and mask of one object disagree"
    )


def test_keypoint_edits_reach_the_points_the_worker_trains_on(tmp_path: Path, det: Any) -> None:
    scene = make_scene(tmp_path, "keypoints")
    first = pose_truth()
    post_labels(scene, "a.json", coco_bytes(first, CLASSES, KEYPOINT_NAMES))
    v1 = new_version(scene)
    check_pose(det, scene, spec_of(scene, v1, "keypointrcnn_resnet50_fpn"), first)

    second = edit_pose(first)
    post_labels(scene, "b.json", coco_bytes(second, CLASSES, KEYPOINT_NAMES))
    remove_class(scene, ["dog", "bird"])
    v2 = new_version(scene)
    spec = spec_of(scene, v2, "keypointrcnn_resnet50_fpn")
    assert spec["classes"] == ["dog", "bird"]
    check_pose(det, scene, spec, kept(second, "cat"))

    old = spec_of(scene, v1, "keypointrcnn_resnet50_fpn")  # frozen: the old point, the old class order
    moved = items_by_index(scene, old)[0][1]["objects"][0]
    assert moved["label"] == 0 and moved["keypoints"][0][:2] == pytest.approx([8 / 64, 6 / 48])


def test_keypoint_box_covers_the_points_when_a_point_was_moved_outside_the_stored_box(
    tmp_path: Path, det: Any
) -> None:
    scene = make_scene(tmp_path, "keypoints")
    truth = pose_truth()
    stale = replace(truth[0][0], bbox=(8, 6, 10, 10), points=((50, 40, 2), (12, 10, 2), (14, 12, 2)))
    post_labels(scene, "a.json", coco_bytes(edited(truth, 0, [stale]), CLASSES, KEYPOINT_NAMES))
    spec = spec_of(scene, new_version(scene), "keypointrcnn_resnet50_fpn")
    width, height = size_of(0)
    target = det.build_target(items_by_index(scene, spec)[0][1], width, height, "keypoints", 3)
    x1, y1, x2, y2 = target["boxes"][0].tolist()
    inside = [
        (x1 - 1 <= x <= x2 + 1 and y1 - 1 <= y <= y2 + 1) for x, y, _ in target["keypoints"][0].tolist()
    ]
    assert all(inside), f"a visible point lies outside the training box {target['boxes'][0].tolist()}"


def test_regression_edits_reach_the_values_the_worker_trains_on(tmp_path: Path) -> None:
    """A value changed after version 1 is in version 2's spec, and the worker reads it normalised."""
    reg = load_worker("regression")
    client, state = make_client(tmp_path)
    made = client.post("/api/projects", json={"name": "R", "task": "regression", "classes": ["age"]})
    assert made.status_code == 200
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(10)]
    assert upload(client, 1, paths).status_code == 200
    ids = sorted(r.id for r in state.manifest(1).all())
    project_dir = state.store.dir(1)
    for number, offset in ((1, 0.0), (2, 100.0)):
        truth = freeze_values(client, state, ids, offset)
        spec = build_spec(
            project_dir,
            RunConfig(dataset=number, model="reg_resnet18"),
            get_model("reg_resnet18"),
            project_dir / "runs" / f"r{number}",
            DatasetStore(project_dir).read(number),
        )
        rows = [item for part in spec["parts"].values() for item in part]
        assert sorted(r["values"][0] for r in rows) == sorted(truth.values())
        train = spec["parts"]["train"]
        stats = reg.target_stats(train, 1)
        _, normal, mask = reg.ValueDataset(train, lambda image: reg.torch.zeros(3, 8, 8), *stats)[0]
        expected = (train[0]["values"][0] - stats[0][0]) / stats[1][0]
        assert float(normal[0]) == pytest.approx(expected) and float(mask[0]) == 1.0
