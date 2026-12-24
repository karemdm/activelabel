"""COCO polygons and keypoints and YOLO segmentation and pose: imports and re-imports are exact."""

import json
from typing import Any

import pytest
from importer_rig import (
    CLASSES,
    COCO_IDS,
    NAMES,
    RING_A,
    RING_B,
    RING_HOLE,
    H,
    W,
    box,
    flat,
    make_rig,
    poly,
    pose,
    same_images,
)


# -- COCO: polygons, keypoints, size ------------------------------------------------------------------
def coco_doc(anns: list[dict[str, Any]], names: tuple[str, ...] = NAMES[:3], **extra: Any) -> str:
    """A COCO file with these annotations (``image`` is an image name) and one category per class.

    Args:
        anns: annotations; ``image`` (a file name) is replaced by ``image_id``.
        names: images listed in the file.
        **extra: extra keys of the category (``keypoints``).

    Returns:
        The JSON text.
    """
    images = [{"id": 10 + 5 * i, "file_name": n, "width": W, "height": H} for i, n in enumerate(names)]
    out = []
    for i, ann in enumerate(anns):
        ann = dict(ann)
        ann["image_id"] = 10 + 5 * names.index(ann.pop("image"))
        ann.setdefault("id", 100 + i)
        out.append(ann)
    cats = [{"id": COCO_IDS[c], "name": c, **extra} for c in CLASSES]
    return json.dumps({"images": images, "annotations": out, "categories": cats})


def seg(image: str, cls: str, rings: list[list[tuple[float, float]]], bbox: list[float] | None = None):
    """A COCO segmentation annotation.

    Args:
        image: image file name.
        cls: class name.
        rings: polygon rings in pixels.
        bbox: ``[x, y, w, h]`` or None to leave it out.

    Returns:
        The annotation dict.
    """
    ann: dict[str, Any] = {
        "image": image,
        "category_id": COCO_IDS[cls],
        "segmentation": [[v for p in ring for v in p] for ring in rings],
        "iscrowd": 0,
    }
    if bbox:
        ann["bbox"] = bbox
    return ann


def test_coco_segmentation_import_and_edit(tmp_path):
    rig = make_rig(tmp_path, task="segmentation")
    v1 = coco_doc(
        [
            seg("a.png", "cat", [RING_A, RING_HOLE], [10, 5, 40, 35]),  # two rings and the file's box
            seg("a.png", "dog", [RING_B]),  # no box in the file: taken around the polygon
            seg("b.png", "bird", [RING_B]),
        ]
    )
    rig.load([("seg.json", v1)])
    same_images(
        rig.stored(),
        {
            "a.png": [poly("cat", [RING_A, RING_HOLE], (10, 5, 40, 35)), poly("dog", [RING_B])],
            "b.png": [poly("bird", [RING_B])],
            "c.png": [],
            "d.png": None,
            "e.png": None,
        },
        "seg v1",
    )
    moved = [(10, 5), (40, 8), (51, 31), (20, 40)]  # one vertex changed
    v2 = coco_doc([seg("a.png", "cat", [moved, RING_HOLE], [10, 5, 41, 35]), seg("c.png", "dog", [RING_B])])
    rig.load([("seg.json", v2)])
    same_images(
        rig.stored(),
        {
            "a.png": [poly("cat", [moved, RING_HOLE], (10, 5, 41, 35))],
            "b.png": None,
            "c.png": [poly("dog", [RING_B])],
            "d.png": None,
            "e.png": None,
        },
        "seg v2",
    )


KP_NAMES = ["nose", "left", "right"]


def kp_ann(image: str, cls: str, bbox: list[float], pts: list[tuple[float, float, int]]) -> dict[str, Any]:
    """A COCO keypoints annotation.

    Args:
        image: image file name.
        cls: class name.
        bbox: ``[x, y, w, h]`` in pixels.
        pts: ``(x, y, v)`` per keypoint in pixels.

    Returns:
        The annotation dict.
    """
    return {
        "image": image,
        "category_id": COCO_IDS[cls],
        "bbox": bbox,
        "keypoints": [n for p in pts for n in p],
        "num_keypoints": sum(1 for p in pts if p[2] > 0),
    }


def test_coco_keypoints_visibility_and_edit(tmp_path):
    rig = make_rig(tmp_path, task="keypoints")
    p1 = [(10, 10, 2), (20, 30, 1), (0, 0, 0)]  # visible, hidden, not labelled
    p2 = [(40, 5, 2), (50, 6, 2), (45, 40, 2)]
    v1 = coco_doc(
        [kp_ann("a.png", "cat", [5, 5, 30, 30], p1), kp_ann("b.png", "dog", [30, 2, 25, 40], p2)],
        keypoints=KP_NAMES,
    )
    rig.load([("kp.json", v1)])
    same_images(
        rig.stored(),
        {
            "a.png": [pose("cat", (5, 5, 30, 30), p1)],
            "b.png": [pose("dog", (30, 2, 25, 40), p2)],
            "c.png": [],
            "d.png": None,
            "e.png": None,
        },
        "kp v1",
    )
    p1_moved = [(11, 10, 2), (20, 31, 2), (0, 0, 0)]  # one point moved, one made visible
    v2 = coco_doc(
        [kp_ann("a.png", "cat", [5, 5, 30, 30], p1_moved), kp_ann("c.png", "bird", [1, 1, 10, 10], p2)],
        keypoints=KP_NAMES,
    )
    rig.load([("kp.json", v2)])
    same_images(
        rig.stored(),
        {
            "a.png": [pose("cat", (5, 5, 30, 30), p1_moved)],
            "b.png": None,
            "c.png": [pose("bird", (1, 1, 10, 10), p2)],
            "d.png": None,
            "e.png": None,
        },
        "kp v2",
    )


def test_coco_declared_image_size_scales_the_coordinates_and_is_reported(tmp_path):
    rig = make_rig(tmp_path)
    text = json.dumps(
        {
            "images": [{"id": 1, "file_name": "a.png", "width": 640, "height": 480}],
            "annotations": [{"id": 1, "image_id": 1, "category_id": 1, "bbox": [64, 96, 320, 120]}],
            "categories": [{"id": 1, "name": "cat"}],
        }
    )
    report = rig.check([("c.json", text)])
    assert any(p["code"] == "size_mismatch" for p in report["problems"])
    rig.load([("c.json", text)])
    same_images(rig.stored(), {"a.png": [box("cat", 6.4, 9.6, 32, 12)], **dict.fromkeys(NAMES[1:])}, "scaled")


@pytest.mark.parametrize("kind", ["polygon", "keypoints"])
def test_coco_geometry_outside_the_image_is_reported_not_changed_silently(tmp_path, kind):
    rig = make_rig(tmp_path, task="segmentation" if kind == "polygon" else "keypoints")
    if kind == "polygon":
        ann = seg("a.png", "cat", [[(10, 5), (80, 8), (50, 30)]])  # one vertex 16 px outside
        text = coco_doc([ann])
    else:
        text = coco_doc([kp_ann("a.png", "cat", [5, 5, 30, 30], [(10, 10, 2), (90, 30, 2), (20, 20, 2)])])
    report = rig.check([("x.json", text)])
    codes = {p["code"] for p in report["problems"]}
    assert codes & {"box_clipped", "geometry_clipped", "polygon_clipped", "point_clipped"}, (
        f"the {kind} was moved to the image border without any warning: {sorted(codes)}"
    )


# -- YOLO: segmentation and pose ------------------------------------------------------------------------
def yolo_poly(cls: int, ring: list[tuple[float, float]]) -> str:
    """A YOLO segmentation line from pixel points.

    Args:
        cls: class index.
        ring: ``(x, y)`` in pixels.

    Returns:
        The line.
    """
    return f"{cls} " + " ".join(f"{x / W!r} {y / H!r}" for x, y in ring) + "\n"


def test_yolo_segmentation_import_and_edit(tmp_path):
    rig = make_rig(tmp_path, task="segmentation")
    yaml = ("data.yaml", "names: [cat, dog, bird]")
    rig.load([yaml, ("a.txt", yolo_poly(0, RING_A) + yolo_poly(1, RING_B)), ("b.txt", yolo_poly(2, RING_B))])
    same_images(
        rig.stored(),
        {
            "a.png": [poly("cat", [RING_A]), poly("dog", [RING_B])],
            "b.png": [poly("bird", [RING_B])],
            "c.png": None,
            "d.png": None,
            "e.png": None,
        },
        "yolo seg v1",
    )
    moved = [(10, 5), (40, 8), (51, 31), (20, 40)]
    rig.load([yaml, ("a.txt", yolo_poly(0, moved)), ("c.txt", yolo_poly(1, RING_B))])
    same_images(
        rig.stored(),
        {
            "a.png": [poly("cat", [moved])],
            "b.png": None,
            "c.png": [poly("dog", [RING_B])],
            "d.png": None,
            "e.png": None,
        },
        "yolo seg v2",
    )


def yolo_pose(cls: int, bbox: tuple[float, float, float, float], pts: list[tuple[float, float, int]]) -> str:
    """A YOLO pose line (box then ``x y v`` per point) from pixels.

    Args:
        cls: class index.
        bbox: ``(x, y, w, h)`` in pixels.
        pts: ``(x, y, v)`` in pixels.

    Returns:
        The line.
    """
    x, y, w, h = bbox
    head = f"{cls} {(x + w / 2) / W!r} {(y + h / 2) / H!r} {w / W!r} {h / H!r} "
    return head + " ".join(f"{px / W!r} {py / H!r} {v}" for px, py, v in pts) + "\n"


def test_yolo_pose_with_kpt_shape_import_and_edit(tmp_path):
    rig = make_rig(tmp_path, task="keypoints")
    yaml = ("data.yaml", "names: [cat, dog]\nkpt_shape: [3, 3]\n")
    p1 = [(10, 10, 2), (20, 30, 1), (0, 0, 0)]
    p2 = [(40, 5, 2), (50, 6, 2), (45, 40, 2)]
    box1, box2 = (5, 5, 30, 30), (30, 2, 25, 40)
    rig.load([yaml, ("a.txt", yolo_pose(0, box1, p1)), ("b.txt", yolo_pose(1, box2, p2))])
    same_images(
        rig.stored(),
        {
            "a.png": [pose("cat", box1, p1)],
            "b.png": [pose("dog", box2, p2)],
            "c.png": None,
            "d.png": None,
            "e.png": None,
        },
        "yolo pose v1",
    )
    p1_moved = [(10, 11, 2), (20, 30, 2), (0, 0, 0)]
    rig.load([yaml, ("a.txt", yolo_pose(0, box1, p1_moved)), ("c.txt", yolo_pose(1, box2, p2))])
    same_images(
        rig.stored(),
        {
            "a.png": [pose("cat", box1, p1_moved)],
            "b.png": None,
            "c.png": [pose("dog", box2, p2)],
            "d.png": None,
            "e.png": None,
        },
        "yolo pose v2",
    )


def test_yolo_pose_with_two_values_per_point_marks_unset_points_not_labelled(tmp_path):
    rig = make_rig(tmp_path, task="keypoints")
    line = "0 0.5 0.5 0.5 0.5 0.25 0.25 0 0 0.75 0.5\n"
    rig.load([("data.yaml", "names: [cat]\nkpt_shape: [3, 2]\n"), ("a.txt", line)])
    got = rig.stored()["a.png"][0].keypoints
    assert flat(got) == pytest.approx([0.25, 0.25, 2, 0, 0, 0, 0.75, 0.5, 2])


@pytest.mark.parametrize(
    "points",
    [
        1,
        2,
        3,
        4,
        5,
        6,
    ],
)
def test_yolo_pose_without_kpt_shape_is_read_as_pose_for_any_point_count(tmp_path, points):
    rig = make_rig(tmp_path, task="keypoints")
    pts = [(10 + i, 10 + 2 * i, 2) for i in range(points)]
    report = rig.check([("data.yaml", "names: [cat]"), ("a.txt", yolo_pose(0, (5, 5, 30, 30), pts))])
    assert report["inferred_task"] == "keypoints", (
        f"{points} points ({5 + 3 * points} values) were read as {report['inferred_task']}"
    )
