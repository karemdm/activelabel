"""The lines of an Ultralytics label file, shared by the YOLO export and the YOLO worker (#2385).

``class cx cy w h`` for a box, ``class x1 y1 x2 y2 ...`` for the polygon of an object (its rings and holes
joined into one by :func:`rings.merge_shape`, so an object in several parts stays one object and its holes
stay empty) and ``class cx cy w h x y visibility ...`` for a pose. One implementation, so the file the export
writes is the file the training reads.

Standalone like the workers, with the standard library only, so ActiveLabel itself (the YOLO export) and the
training environment (the YOLO worker) share it.
"""

from __future__ import annotations

from typing import Any

try:
    from activelabel.training.workers.rings import merge_shape
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    from rings import merge_shape  # type: ignore[no-redef]


def clip_unit(value: float) -> float:
    """A coordinate limited to the photo.

    Args:
        value: relative coordinate.

    Returns:
        The value between 0 and 1.
    """
    return min(max(value, 0.0), 1.0)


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


def _pair(point: list[float]) -> str:
    """A point as written in a label file.

    Args:
        point: relative ``[x, y, ...]``.

    Returns:
        ``"x y"`` inside 0..1 with six decimals.
    """
    return f"{clip_unit(point[0]):.6f} {clip_unit(point[1]):.6f}"


def label_lines(objects: list[dict[str, Any]], task: str, num_keypoints: int) -> list[str]:
    """The lines of an Ultralytics label file for the objects of an image (coordinates relative to it).

    Args:
        objects: spec objects (``label`` class index plus ``bbox``, ``polygons`` with ``holes``, or
            ``keypoints``).
        task: ``detection``, ``instance`` or ``keypoints``.
        num_keypoints: points per object (pose).

    Returns:
        ``class cx cy w h`` for detection; ``class x1 y1 x2 y2 ...`` per object for instance segmentation
        (its rings of at least 3 points and its holes joined into one by ``rings.merge_shape``); ``class cx
        cy w h x y visibility ...`` for pose. Objects without the shape, whose box has no area or (pose)
        without points or with another number of them are left out. Empty for a background image.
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
                lines.append(f"{cls} " + " ".join(_pair(p) for p in ring))
            continue
        head = f"{cls} {(x1 + x2) / 2:.6f} {(y1 + y2) / 2:.6f} {x2 - x1:.6f} {y2 - y1:.6f}"
        if task == "keypoints":
            points = list(obj.get("keypoints") or [])
            if not points or len(points) != num_keypoints:
                continue
            head += "".join(f" {_pair(p)} {int(p[2] if len(p) > 2 else 2)}" for p in points)
        lines.append(head)
    return lines
