"""Shared builders of the tests of runner."""

import importlib.util
import json
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from api_client import make_client, upload
from PIL import Image, ImageDraw
from sample_images import make_image

from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.geometry import POSE_MARGIN, POSE_MIN_MARGIN
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.catalog.registry import get_model
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.spec import build_spec

WORKERS = Path(__file__).parents[2] / "src" / "activelabel" / "training" / "workers"
CLASSES = ["cat", "dog", "bird"]
SIZES = [(64, 48), (80, 40)]  # width, height: never square, alternating per image
IMAGES = 10
SPLIT = {"train": 60, "val": 20, "test": 20}
KEYPOINT_NAMES = ["head", "hand", "foot"]
PAINT_SCALE = 4  # paint() draws the rings this many times larger
Ring = tuple[tuple[float, float], ...]


@dataclass(frozen=True)
class Obj:
    """One expected object, in absolute pixels (the way a COCO file writes it).

    Attributes:
        cls: class name.
        bbox: ``(x, y, w, h)`` or None.
        rings: polygon rings.
        points: keypoints ``(x, y, visibility)``.
    """

    cls: str
    bbox: tuple[float, float, float, float] | None = None
    rings: tuple[Ring, ...] = ()
    points: tuple[tuple[float, float, int], ...] = ()


Truth = dict[int, list[Obj]]


@dataclass
class Scene:
    """A project with its images.

    Attributes:
        client: API test client.
        state: application state of the temporary workspace.
        pid: project id.
        ids: image id by image index.
    """

    client: Any
    state: Any
    pid: int
    ids: dict[int, str]

    @property
    def project_dir(self) -> Path:
        """Folder of the project."""
        return self.state.store.dir(self.pid)


def load_worker(name: str) -> Any:
    """Import a standalone worker script as a module.

    Args:
        name: file name without ``.py`` (``detection`` or ``segmentation``).

    Returns:
        The loaded module (the test is skipped where torch is missing: the workers import it at the top).
    """
    pytest.importorskip("torch", reason="the training workers need torch (the 'training workers' CI job)")
    spec = importlib.util.spec_from_file_location(f"{name}_worker_rt", WORKERS / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[f"{name}_worker_rt"] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def det() -> Any:
    """The images and targets of the detection worker (also used for instance segmentation and keypoints)."""
    return load_worker("detection_data")


@pytest.fixture(scope="module")
def seg() -> Any:
    """The images and masks of the semantic segmentation worker."""
    return load_worker("segmentation_data")


def image_name(index: int) -> str:
    """File name of image ``index``."""
    return f"img{index}.png"


def size_of(index: int) -> tuple[int, int]:
    """``(width, height)`` of image ``index``."""
    return SIZES[index % 2]


def make_scene(tmp_path: Path, task: str, classes: list[str] | None = None) -> Scene:
    """Create a project of ``task`` and upload ``IMAGES`` images of alternating non-square sizes.

    Args:
        tmp_path: temporary folder (the workspace goes inside).
        task: project type.
        classes: class names of the project (default ``CLASSES``).

    Returns:
        The scene.
    """
    client, state = make_client(tmp_path)
    state.store.create("P", "", task, classes or CLASSES)
    paths = [
        make_image(tmp_path / "src" / image_name(k), size=size_of(k), seed=k, fmt="PNG")
        for k in range(IMAGES)
    ]
    assert upload(client, 1, paths).status_code == 200
    by_name = {r.name: r.id for r in state.manifest(1).all()}
    return Scene(client, state, 1, {k: by_name[image_name(k)] for k in range(IMAGES)})


def post_labels(scene: Scene, filename: str, content: bytes, mode: str = "replace") -> dict[str, Any]:
    """Upload one annotation file and apply it as the person would (check, then ``import``).

    Args:
        scene: the project.
        filename: name of the file (decides the format by content).
        content: file bytes.
        mode: ``replace`` or ``merge``.

    Returns:
        The summary of the apply call.
    """
    url = f"/api/projects/{scene.pid}/annotations"
    reply = scene.client.post(url, files=[("files", (filename, content))])
    assert reply.status_code == 200, reply.text
    report = reply.json()
    assert report["can_import"] and "import" in report["options"], report
    applied = scene.client.post(f"{url}/{report['token']}/apply", json={"action": "import", "mode": mode})
    assert applied.status_code == 200, applied.text
    return applied.json()


def coco_bytes(truth: Truth, categories: list[str], keypoint_names: list[str] | None = None) -> bytes:
    """A COCO file for the truth (absolute pixels, the real image sizes).

    Args:
        truth: objects per image index.
        categories: category names (ids are positions + 1).
        keypoint_names: names of the points of each category, for pose.

    Returns:
        JSON bytes.
    """
    images = [
        {"id": k + 1, "file_name": image_name(k), "width": size_of(k)[0], "height": size_of(k)[1]}
        for k in range(IMAGES)
    ]
    cats = [
        {"id": i + 1, "name": name, **({"keypoints": keypoint_names} if keypoint_names else {})}
        for i, name in enumerate(categories)
    ]
    annotations: list[dict[str, Any]] = []
    for k, objects in sorted(truth.items()):
        for obj in objects:
            ann: dict[str, Any] = {
                "id": len(annotations) + 1,
                "image_id": k + 1,
                "category_id": categories.index(obj.cls) + 1,
                "iscrowd": 0,
            }
            if obj.bbox:
                ann["bbox"] = list(obj.bbox)
            if obj.rings:
                ann["segmentation"] = [[v for point in ring for v in point] for ring in obj.rings]
            if obj.points:
                ann["keypoints"] = [v for point in obj.points for v in point]
                ann["num_keypoints"] = sum(1 for p in obj.points if p[2] > 0)
            annotations.append(ann)
    return json.dumps({"images": images, "categories": cats, "annotations": annotations}).encode()


def tags_bytes(tags: dict[int, str]) -> bytes:
    """A CVAT for images XML file with one class tag per image (image classification).

    Args:
        tags: class name by image index; images that are not in it are listed without a tag.

    Returns:
        XML bytes.
    """
    rows = ""
    for k in range(IMAGES):
        width, height = size_of(k)
        tag = f'<tag label="{tags[k]}" source="manual"/>' if k in tags else ""
        rows += f'<image id="{k}" name="{image_name(k)}" width="{width}" height="{height}">{tag}</image>'
    return f'<?xml version="1.0"?><annotations><version>1.1</version>{rows}</annotations>'.encode()


def new_version(scene: Scene) -> int:
    """Create a dataset version with a fixed seed and a train/val/test split.

    Args:
        scene: the project.

    Returns:
        The version number.
    """
    reply = scene.client.post(f"/api/projects/{scene.pid}/datasets", json={"split": SPLIT, "seed": 7})
    assert reply.status_code == 200, reply.text
    return reply.json()["version"]


def remove_class(scene: Scene, remaining: list[str]) -> None:
    """Change the classes of the project to ``remaining``, removing the annotations of the others.

    Args:
        scene: the project.
        remaining: the class list after the change.
    """
    body = {"classes": remaining, "classes_action": "remove_annotations"}
    reply = scene.client.patch(f"/api/projects/{scene.pid}", json=body)
    assert reply.status_code == 200, reply.text


def spec_of(scene: Scene, number: int, model_id: str) -> dict[str, Any]:
    """The ``spec.json`` content of a run on a version.

    Args:
        scene: the project.
        number: dataset version.
        model_id: catalog model.

    Returns:
        The spec.
    """
    model = get_model(model_id)
    assert model is not None
    version = DatasetStore(scene.project_dir).read(number)
    run_dir = scene.project_dir / "runs" / "r1"
    return build_spec(scene.project_dir, RunConfig(dataset=number, model=model_id), model, run_dir, version)


def items_by_index(scene: Scene, spec: dict[str, Any]) -> dict[int, tuple[str, dict[str, Any]]]:
    """Items of a spec by image index, with the part each one is in.

    Args:
        scene: the project.
        spec: a spec.

    Returns:
        ``{index: (part, item)}``; an image that is in two places fails the test.
    """
    manifest = Manifest(scene.project_dir)
    record_of = {str(manifest.file_path(r).resolve()): r.name for r in manifest.all()}
    out: dict[int, tuple[str, dict[str, Any]]] = {}
    for part, items in spec["parts"].items():
        for item in items:
            index = int(record_of[item["path"]][3:].split(".")[0])
            assert index not in out, f"image {index} is in two parts"
            out[index] = (part, item)
    return out


def kept(truth: Truth, removed: str | None) -> Truth:
    """The truth without the objects of a removed class (images left empty are dropped).

    Args:
        truth: objects per image index.
        removed: the class name that was removed, or None.

    Returns:
        The expected truth.
    """
    out = {k: [o for o in v if o.cls != removed] for k, v in truth.items()}
    return {k: v for k, v in out.items() if v}


def edited(truth: Truth, index: int, objects: list[Obj]) -> Truth:
    """A copy of the truth with the objects of one image replaced (empty list: no objects).

    Args:
        truth: objects per image index.
        index: the image.
        objects: its new objects.

    Returns:
        The new truth.
    """
    out = {k: list(v) for k, v in truth.items()}
    out[index] = objects
    return out


def assert_same_images(scene: Scene, spec: dict[str, Any], truth: Truth) -> dict[int, tuple[str, dict]]:
    """The spec has exactly the images that have labels, in the three parts.

    Args:
        scene: the project.
        spec: a spec.
        truth: the expected objects per image index.

    Returns:
        The items by image index.
    """
    items = items_by_index(scene, spec)
    assert set(items) == {k for k, v in truth.items() if v}
    assert all(spec["parts"][p] for p in ("train", "val", "test"))
    return items


def extent(rings: tuple[Ring, ...]) -> tuple[float, float, float, float]:
    """``(x, y, w, h)`` around rings."""
    xs = [p[0] for r in rings for p in r]
    ys = [p[1] for r in rings for p in r]
    return (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))


def poly(*rings: Ring, bbox: tuple[float, float, float, float] | None = None, cls: str = "cat") -> Obj:
    """A polygon object whose box is the extent of its rings (unless ``bbox`` is given).

    Args:
        rings: the rings, absolute pixels.
        bbox: a box to store instead of the extent.
        cls: class name.

    Returns:
        The object.
    """
    return Obj(cls, bbox or extent(rings), rings)


def paint(rings: tuple[Ring, ...], width: int, height: int, value: int = 1) -> np.ndarray:
    """An independent rendering of rings (absolute pixels, pixel-edge convention) with PIL.

    PIL takes an integer coordinate as a pixel center: the rings are drawn four times larger and each pixel
    reads the sub-pixel at its center (4c + 2 is 4 (c + 0.5)), so a pixel is inside when its center is.

    Args:
        rings: the rings.
        width: image width.
        height: image height.
        value: pixel value inside.

    Returns:
        ``(height, width)`` uint8 array.
    """
    image = Image.new("L", (width * PAINT_SCALE, height * PAINT_SCALE), 0)
    draw = ImageDraw.Draw(image)
    for ring in rings:
        draw.polygon([(x * PAINT_SCALE, y * PAINT_SCALE) for x, y in ring], fill=value)
    return np.array(image, dtype=np.uint8)[PAINT_SCALE // 2 :: PAINT_SCALE, PAINT_SCALE // 2 :: PAINT_SCALE]


def iou(a: np.ndarray, b: np.ndarray) -> float:
    """Intersection over union of two binary masks (1.0 when both are empty)."""
    union = np.logical_or(a, b).sum()
    return 1.0 if union == 0 else float(np.logical_and(a, b).sum() / union)


def rel_box(obj: Obj, width: int, height: int) -> list[float]:
    """Relative ``[x, y, w, h]`` of an object's box."""
    assert obj.bbox is not None
    x, y, w, h = obj.bbox
    return [x / width, y / height, w / width, h / height]


# ---------------------------------------------------------------------------------------------------
# truth of each project type: version 1, the edit, and what is expected afterwards
# ---------------------------------------------------------------------------------------------------
def box_truth() -> Truth:
    """Two boxes per image; x, y, w, h all different so a mix-up shows."""
    out: Truth = {}
    for k in range(IMAGES):
        out[k] = [
            Obj(CLASSES[k % 3], (4 + k, 3 + k, 20 + k, 10 + k)),
            Obj(CLASSES[(k + 1) % 3], (30, 20, 12 + k % 3, 10)),
        ]
    return out


def edit_boxes(truth: Truth) -> Truth:
    """Class change, move and resize, add, delete (the class removal comes after)."""
    out = edited(truth, 0, [replace(truth[0][0], cls="bird"), truth[0][1]])
    out = edited(out, 1, [replace(out[1][0], bbox=(10, 12, 30, 20)), out[1][1]])
    out = edited(out, 2, [*out[2], Obj("dog", (2, 2, 15, 9))])
    return edited(out, 3, [out[3][0]])


def ring_truth() -> Truth:
    """A triangle and (on even images) a rectangle per image, boxes equal to the extent."""
    out: Truth = {}
    for k in range(IMAGES):
        triangle: Ring = ((6 + k, 6), (30 + k, 8), (10 + k, 30))
        rectangle: Ring = ((36, 18), (56, 18), (56, 34), (36, 34))
        objects = [poly(triangle, cls=CLASSES[k % 3])]
        if k % 2 == 0:
            objects.append(poly(rectangle, cls=CLASSES[(k + 1) % 3]))
        out[k] = objects
    return out


MOVED: Ring = ((7, 6), (31, 28), (11, 30))  # image 1: the second vertex of the triangle moved down


def edit_rings(truth: Truth) -> Truth:
    """Class change, one vertex moved, objects added (counter-clockwise, closed ring), one deleted."""
    out = edited(truth, 0, [replace(truth[0][0], cls="bird"), truth[0][1]])
    out = edited(out, 1, [poly(MOVED, cls=truth[1][0].cls)])
    out = edited(out, 2, [*out[2], poly(((20, 10), (40, 10), (30, 30)), cls="dog")])  # counter-clockwise
    out = edited(out, 3, [poly(((6, 6), (20, 6), (20, 30), (6, 30), (6, 6)), cls="dog")])  # closed ring
    return edited(out, 4, [out[4][0]])


def pose_truth() -> Truth:
    """One object per image with three points: head, hand, foot."""
    out: Truth = {}
    for k in range(IMAGES):
        points = ((8 + k, 6, 2), (28 + k, 12, 2), (14 + k, 30, 2))
        out[k] = [Obj(CLASSES[k % 3], (6 + k, 4, 26, 30), points=points)]
    return out


def edit_pose(truth: Truth) -> Truth:
    """Move a point, hide one (v=0) and occlude one (v=1), add an object without a box, delete one."""
    moved = replace(truth[0][0], points=((10, 9, 2), *truth[0][0].points[1:]))
    out = edited(truth, 0, [moved])
    out = edited(out, 1, [replace(out[1][0], points=(out[1][0].points[0], (33, 21, 0), (20, 28, 1)))])
    out = edited(out, 2, [*out[2], Obj("dog", None, points=((20, 8, 2), (40, 14, 2), (25, 30, 1)))])
    return edited(out, 3, [replace(truth[3][0], cls="dog")])


# ---------------------------------------------------------------------------------------------------
# classification
# ---------------------------------------------------------------------------------------------------
def tag_truth() -> dict[int, str]:
    """Image 0..8 labeled in turn cat, dog, bird; image 9 is not labeled."""
    return {k: CLASSES[k % 3] for k in range(9)}


# ---------------------------------------------------------------------------------------------------
# detection
# ---------------------------------------------------------------------------------------------------
def check_boxes(det: Any, scene: Scene, spec: dict[str, Any], truth: Truth) -> None:
    """Class indexes, relative boxes (spec) and pixel boxes (worker target) of every image.

    Args:
        det: the images and targets of the detection worker.
        scene: the project.
        spec: the spec of a ``fasterrcnn`` run.
        truth: expected objects per image index.
    """
    classes = spec["classes"]
    for k, (_, item) in assert_same_images(scene, spec, truth).items():
        width, height = size_of(k)
        want = truth[k]
        assert [o["label"] for o in item["objects"]] == [classes.index(o.cls) for o in want], f"image {k}"
        for got, obj in zip(item["objects"], want, strict=True):
            assert got["bbox"] == pytest.approx(rel_box(obj, width, height), abs=1e-6), f"image {k}"
        target = det.build_target(item, width, height, "detection", 0)
        x, y, w, h = zip(*[o.bbox for o in want if o.bbox], strict=True)
        expected = np.array([x, y, np.add(x, w), np.add(y, h)]).T
        assert target["boxes"] == pytest.approx(expected, abs=1e-3), f"image {k}"
        assert target["labels"].tolist() == [classes.index(o.cls) + 1 for o in want]


# ---------------------------------------------------------------------------------------------------
# segmentation: instance (detection worker) and semantic (segmentation worker)
# ---------------------------------------------------------------------------------------------------
def check_instance(det: Any, scene: Scene, spec: dict[str, Any], truth: Truth) -> None:
    """Boxes, class indexes and masks of every image of an instance segmentation spec.

    Args:
        det: the images and targets of the detection worker.
        scene: the project.
        spec: the spec of a ``maskrcnn`` run.
        truth: expected objects per image index.
    """
    classes = spec["classes"]
    for k, (_, item) in assert_same_images(scene, spec, truth).items():
        width, height = size_of(k)
        want = truth[k]
        assert [o["label"] for o in item["objects"]] == [classes.index(o.cls) for o in want], f"image {k}"
        target = det.build_target(item, width, height, "instance", 0)
        assert len(target["masks"]) == len(want)
        for n, obj in enumerate(want):
            assert iou(target["masks"][n], paint(obj.rings, width, height)) > 0.97, f"image {k} object {n}"
            x, y, w, h = extent(obj.rings)
            assert target["boxes"][n].tolist() == pytest.approx([x, y, x + w, y + h], abs=1e-3)


def check_semantic(seg: Any, scene: Scene, spec: dict[str, Any], truth: Truth) -> None:
    """The class mask of every image of a semantic spec (later objects paint over earlier ones).

    Args:
        seg: the images and masks of the segmentation worker.
        scene: the project.
        spec: the spec of a ``deeplabv3`` run.
        truth: expected objects per image index.
    """
    classes = spec["classes"]
    for k, (_, item) in assert_same_images(scene, spec, truth).items():
        width, height = size_of(k)
        mask = np.array(seg.rasterize_mask(item["objects"], width, height, classes))
        expected = np.zeros((height, width), dtype=np.uint8)
        for obj in truth[k]:
            painted = paint(obj.rings, width, height, classes.index(obj.cls) + 1)
            expected[painted > 0] = painted[painted > 0]
        assert (mask != expected).mean() < 0.01, f"image {k}"
        assert set(np.unique(mask)) <= {0, *range(1, len(classes) + 1)}


# ---------------------------------------------------------------------------------------------------
# keypoints
# ---------------------------------------------------------------------------------------------------
def check_pose(det: Any, scene: Scene, spec: dict[str, Any], truth: Truth) -> None:
    """Class indexes, relative points (spec) and pixel points and boxes (worker target).

    Args:
        det: the images and targets of the detection worker.
        scene: the project.
        spec: the spec of a ``keypointrcnn`` run.
        truth: expected objects per image index.
    """
    classes = spec["classes"]
    assert spec["num_keypoints"] == len(KEYPOINT_NAMES)
    for k, (_, item) in assert_same_images(scene, spec, truth).items():
        width, height = size_of(k)
        want = truth[k]
        assert [o["label"] for o in item["objects"]] == [classes.index(o.cls) for o in want], f"image {k}"
        target = det.build_target(item, width, height, "keypoints", spec["num_keypoints"])
        for n, obj in enumerate(want):
            got = item["objects"][n]["keypoints"]
            relative = [[x / width, y / height, v] for x, y, v in obj.points]
            assert np.array(got) == pytest.approx(np.array(relative), abs=1e-6), f"image {k}"
            pixels = [[x, y, v] if v > 0 else [0, 0, 0] for x, y, v in obj.points]
            assert target["keypoints"][n] == pytest.approx(np.array(pixels), abs=1e-3), f"image {k}"
            if obj.bbox:
                x, y, w, h = obj.bbox
                box = [x, y, x + w, y + h]
            else:  # no stored box: the extent of the visible points, grown by the pose margin (#3300)
                shown = [p for p in obj.points if p[2] > 0]
                x1, x2 = min(p[0] for p in shown), max(p[0] for p in shown)
                y1, y2 = min(p[1] for p in shown), max(p[1] for p in shown)
                mx = max((x2 - x1) * POSE_MARGIN, POSE_MIN_MARGIN * width)
                my = max((y2 - y1) * POSE_MARGIN, POSE_MIN_MARGIN * height)
                box = [max(x1 - mx, 0), max(y1 - my, 0), min(x2 + mx, width), min(y2 + my, height)]
            assert target["boxes"][n].tolist() == pytest.approx(box, abs=1e-3), f"image {k}"
        assert target["labels"].tolist() == [classes.index(o.cls) + 1 for o in want]


def freeze_values(client: Any, state: Any, ids: list[str], offset: float) -> dict[str, float]:
    """Give image ``k`` the value ``k + offset``, freeze a dataset version and return the values by image."""
    images = {i: [Label("age", value=float(k) + offset)] for k, i in enumerate(ids)}
    save_annotations(state.store.dir(1), AnnotationSet(Task.REGRESSION, ["age"], images, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    return {i: float(k) + offset for k, i in enumerate(ids)}
