"""The dataset of the YOLO worker: label files, the data YAML and the photo folders Ultralytics reads."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

try:
    from activelabel.training.workers.rings import merge_shape
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    from rings import merge_shape  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]


def object_extent(obj: dict[str, Any]) -> list[float] | None:
    """Relative ``[x1, y1, x2, y2]`` of an object: its box, else the extent of its polygons or visible points.

    Args:
        obj: spec object with a relative ``bbox`` ``[x, y, w, h]``, ``polygons`` or ``keypoints``.

    Returns:
        The box, or ``None`` when the object has no shape.
    """
    if obj.get("bbox"):
        x, y, w, h = obj["bbox"][:4]
        return [x, y, x + w, y + h]
    if obj.get("polygons"):
        points = [p for ring in obj["polygons"] for p in ring]
    else:
        points = [p for p in obj.get("keypoints") or [] if (p[2] if len(p) > 2 else 2) > 0]
    if not points:
        return None
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return [min(xs), min(ys), max(xs), max(ys)]


def clip_unit(value: float) -> float:
    """A coordinate limited to the photo.

    Args:
        value: relative coordinate.

    Returns:
        The value between 0 and 1.
    """
    return min(max(value, 0.0), 1.0)


def move_point(x: float, y: float, layout: tuple[int, int, int, int], size: int) -> tuple[float, float]:
    """A relative point of the photo put in the fitted square input.

    Args:
        x: relative abscissa in the photo.
        y: relative ordinate in the photo.
        layout: ``(scaled width, scaled height, left, top)`` of ``fitting.fit_layout``.
        size: side of the square input.

    Returns:
        The point relative to the input (outside 0..1 when the fit cuts it away).
    """
    width, height, left, top = layout
    return (x * width + left) / size, (y * height + top) / size


def move_object(obj: dict[str, Any], layout: tuple[int, int, int, int] | None, size: int) -> dict[str, Any]:
    """An object with its coordinates put in the fitted square input (relative to the input).

    Args:
        obj: spec object (relative to the photo).
        layout: ``(scaled width, scaled height, left, top)`` of ``fitting.fit_layout`` for the photo;
            ``None`` keeps the coordinates (the photo is not fitted).
        size: side of the square input.

    Returns:
        A copy whose ``bbox``, ``polygons``, ``holes`` and ``keypoints`` are relative to the input; a point
        the fit puts outside the input is clipped (a keypoint becomes not labelled).
    """
    if layout is None:
        return obj
    moved = dict(obj)
    if obj.get("bbox"):
        x, y, w, h = obj["bbox"][:4]
        (x1, y1), (x2, y2) = move_point(x, y, layout, size), move_point(x + w, y + h, layout, size)
        moved["bbox"] = [
            clip_unit(x1),
            clip_unit(y1),
            clip_unit(x2) - clip_unit(x1),
            clip_unit(y2) - clip_unit(y1),
        ]
    for key in ("polygons", "holes"):
        if obj.get(key):
            moved[key] = [
                [[clip_unit(a) for a in move_point(p[0], p[1], layout, size)] for p in ring]
                for ring in obj[key]
            ]
    if obj.get("keypoints"):
        points = []
        for p in obj["keypoints"]:
            x, y = move_point(p[0], p[1], layout, size)
            inside = 0.0 <= x <= 1.0 and 0.0 <= y <= 1.0
            points.append([x, y, p[2] if len(p) > 2 else 2] if inside else [0.0, 0.0, 0])
        moved["keypoints"] = points
    return moved


def label_lines(objects: list[dict[str, Any]], task: str, num_keypoints: int) -> list[str]:
    """The lines of an Ultralytics label file for the objects of an image (coordinates relative to it).

    Args:
        objects: spec objects (``label`` class index plus ``bbox``, ``polygons`` or ``keypoints``).
        task: ``detection``, ``instance`` or ``keypoints``.
        num_keypoints: points per object (pose).

    Returns:
        ``class cx cy w h`` for detection; ``class x1 y1 x2 y2 ...`` per object for instance segmentation
        (its rings of at least 3 points and its holes joined into one by ``rings.merge_shape``, so an object
        in several parts is one instance and its holes stay empty, as in the other workers); ``class cx cy w h
        x y visibility ...`` for pose. Objects without the shape or whose box has no area are left out.
    """
    lines = []
    for obj in objects:
        box = object_extent(obj)
        if box is None:
            continue
        x1, y1, x2, y2 = (clip_unit(v) for v in box)
        if x2 <= x1 or y2 <= y1:
            continue
        cls = int(obj["label"])
        if task == "instance":
            ring = merge_shape(obj.get("polygons") or [], obj.get("holes"))
            if ring:
                lines.append(
                    f"{cls} " + " ".join(f"{clip_unit(p[0]):.6f} {clip_unit(p[1]):.6f}" for p in ring)
                )
            continue
        head = f"{cls} {(x1 + x2) / 2:.6f} {(y1 + y2) / 2:.6f} {x2 - x1:.6f} {y2 - y1:.6f}"
        if task == "keypoints":
            points = list(obj.get("keypoints") or [])
            if len(points) != num_keypoints:
                continue
            head += "".join(f" {p[0]:.6f} {p[1]:.6f} {int(p[2] if len(p) > 2 else 2)}" for p in points)
        lines.append(head)
    return lines


def data_yaml(
    root: Path, classes: list[str], parts: list[str], num_keypoints: int, flip_idx: list[int] | None
) -> str:
    """The text of ``data.yaml`` (JSON-quoted scalars are valid YAML).

    Args:
        root: dataset folder.
        classes: class names, in index order.
        parts: the parts that have images (``train``, ``val``, maybe ``test``).
        num_keypoints: points per object (pose); 0 for the other tasks.
        flip_idx: left/right permutation of the points (pose), else ``None``.

    Returns:
        The YAML text.
    """
    lines = [f"path: {json.dumps(str(root))}"]
    lines += [f"{name}: images/{name}" for name in parts]
    lines.append("names:")
    lines += [f"  {i}: {json.dumps(name)}" for i, name in enumerate(classes)]
    if num_keypoints:
        lines.append(f"kpt_shape: [{num_keypoints}, 3]")
        lines.append(f"flip_idx: {json.dumps(flip_idx or list(range(num_keypoints)))}")
    return "\n".join(lines) + "\n"


def link_or_copy(source: Path, target: Path) -> None:
    """Put a file in the dataset: a hard link when the disk allows it, else a copy (never a symbolic link).

    Args:
        source: the photo.
        target: its place in the dataset.
    """
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)


def prepare_dataset(spec: dict[str, Any], root: Path, flip_idx: list[int] | None) -> Path:
    """Write the Ultralytics dataset of a spec under ``root`` and return its ``data.yaml``.

    Photos are linked (or copied) unless the resize policy is ``stretch`` or ``center_crop``: those are
    fitted to the square input here (``fitting.fit_image``) and their labels move with them. ``letterbox``
    is left to Ultralytics.

    Args:
        spec: the job spec (``parts``, ``classes``, ``task``, ``num_keypoints``, ``params``).
        root: an empty folder for the dataset.
        flip_idx: left/right permutation of the points (pose).

    Returns:
        The path of ``data.yaml``.
    """
    task, classes = spec["task"], spec["classes"]
    points = int(spec.get("num_keypoints") or 0)
    size, policy = int(spec["params"]["image_size"]), str(spec["params"]["resize"])
    names = [name for name in ("train", "val", "test") if spec["parts"].get(name)]
    if task == "classification":
        return prepare_classification(spec, root, names, size, policy)
    for name in names:
        (root / "images" / name).mkdir(parents=True)
        (root / "labels" / name).mkdir(parents=True)
        for k, item in enumerate(spec["parts"][name]):
            source = Path(item["path"])
            stem = f"{k:06d}"
            objects = item.get("objects") or []
            if policy == "letterbox":
                link_or_copy(source, root / "images" / name / f"{stem}{source.suffix.lower() or '.jpg'}")
            else:
                with Image.open(source) as opened:
                    photo = ImageOps.exif_transpose(opened).convert("RGB")
                    layout = fitting.fit_layout(photo.width, photo.height, size, policy)
                    fitting.fit_image(photo, size, policy).save(
                        root / "images" / name / f"{stem}.jpg", quality=95
                    )
                objects = [move_object(o, layout, size) for o in objects]
            text = "\n".join(label_lines(objects, task, points))
            (root / "labels" / name / f"{stem}.txt").write_text(
                text + ("\n" if text else ""), encoding="utf-8"
            )
    yaml = root / "data.yaml"
    yaml.write_text(data_yaml(root, classes, names, points, flip_idx), encoding="utf-8")
    return yaml


def prepare_classification(
    spec: dict[str, Any], root: Path, names: list[str], size: int, policy: str
) -> Path:
    """Write an Ultralytics classification dataset: ``<part>/<class index>/<image>`` under ``root``.

    The class folders are named by the zero-padded index (``0000``...), so Ultralytics, which sorts them by
    name, numbers the classes as the project does; every part has every class folder.

    Args:
        spec: the job spec (``parts`` with ``label`` class indices, ``classes``).
        root: an empty folder for the dataset.
        names: the parts that have images (``train``, ``val``, ``test``).
        size: side of the square input.
        policy: the resize policy (``letterbox`` is left to Ultralytics).

    Returns:
        ``root``, what Ultralytics takes as ``data`` for classification.
    """
    for name in names:
        for index in range(len(spec["classes"])):
            (root / name / f"{index:04d}").mkdir(parents=True)
        for k, item in enumerate(spec["parts"][name]):
            source, folder = Path(item["path"]), root / name / f"{int(item['label']):04d}"
            if policy == "letterbox":
                link_or_copy(source, folder / f"{k:06d}{source.suffix.lower() or '.jpg'}")
            else:
                with Image.open(source) as opened:
                    photo = ImageOps.exif_transpose(opened).convert("RGB")
                    fitting.fit_image(photo, size, policy).save(folder / f"{k:06d}.jpg", quality=95)
    return root
