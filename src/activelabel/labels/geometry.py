"""Boxes of labels: the bounding box of any label, the box of a pose and the overlap of two boxes."""

from __future__ import annotations

from collections.abc import Iterable, Sequence

from activelabel.labels.model import Label, clamp01

#: The margin of the box of a pose on each side, as a share of the tight box of its points (#3300, as the
#: annotator's ``BOX_MARGIN`` in point_geometry.js).
POSE_MARGIN = 0.1
#: The least margin, as a share of the image, so a pose of one point or of points in a line has a box.
POSE_MIN_MARGIN = 0.01


def points_box(points: Iterable[Sequence[float]]) -> list[float]:
    """Bounding box of some points.

    Args:
        points: ``[x, y, ...]`` points (at least one).

    Returns:
        The box ``[x, y, width, height]`` that encloses every point.
    """
    xs, ys = [], []
    for point in points:
        xs.append(point[0])
        ys.append(point[1])
    return [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)]


def pose_box(keypoints: Iterable[Sequence[float]]) -> list[float] | None:
    """The box of the labeled points of a pose, as the annotator draws it (``poseBox``).

    The tight box grown by :data:`POSE_MARGIN` of its size on each side (at least :data:`POSE_MIN_MARGIN` of
    the image), kept on the image and rounded like the annotator stores it.

    Args:
        keypoints: ``[x, y, visibility]`` points, relative; those with visibility 0 are not labeled.

    Returns:
        ``[x, y, width, height]``, relative, or None when no point is labeled.
    """
    placed = [p for p in keypoints if p[2] > 0]
    if not placed:
        return None
    x0, y0, w, h = points_box(placed)
    mx, my = max(w * POSE_MARGIN, POSE_MIN_MARGIN), max(h * POSE_MARGIN, POSE_MIN_MARGIN)
    left, top = round(clamp01(x0 - mx), 6), round(clamp01(y0 - my), 6)
    right, bottom = round(clamp01(x0 + w + mx), 6), round(clamp01(y0 + h + my), 6)
    return [left, top, round(right - left, 6), round(bottom - top, 6)]


def learned_pose_box(label: Label) -> list[float] | None:
    """Box of a pose as the training learns it and the exports write it (its stored box, grown).

    The stored box grows to hold every visible point: a point outside it (an edit, or a file whose box was
    not updated) must stay inside the box the model learns, so the box is the union of both. Without a stored
    box (a COCO pose without ``bbox``) the box is :func:`pose_box`, the annotator's, with its margin (#4374).
    A stored box left without width or height (points in a line) also takes :func:`pose_box`, so the pose is
    never dropped (#4311).

    Args:
        label: a label with keypoints ``[x, y, visibility]`` and maybe a stored box.

    Returns:
        ``[x, y, w, h]`` (relative), or None when there is no box and no visible point.
    """
    shown = [p for p in label.keypoints or [] if (p[2] if len(p) > 2 else 2) > 0]
    corners = [[p[0], p[1]] for p in shown]
    if not label.bbox and shown:
        return pose_box([[p[0], p[1], 2] for p in shown])
    if label.bbox:
        x, y, w, h = label.bbox[:4]
        corners += [[x, y], [x + w, y + h]]
    if not corners:
        return None
    box = points_box(corners)
    margin = pose_box([[p[0], p[1], 2] for p in shown]) if shown and (box[2] <= 0 or box[3] <= 0) else None
    if margin is not None:
        box = points_box([*corners, margin[:2], [margin[0] + margin[2], margin[1] + margin[3]]])
    return box


def rings_box(rings: Iterable[Iterable[Sequence[float]]]) -> list[float]:
    """Bounding box of some polygon rings.

    Args:
        rings: rings of ``[x, y]`` points (at least one point in all).

    Returns:
        The box ``[x, y, width, height]`` that encloses every point.
    """
    return points_box(point for ring in rings for point in ring)


def label_box(label: Label) -> list[float] | None:
    """Bounding box of a label, taken from its box, polygons or visible keypoints.

    Args:
        label: the label.

    Returns:
        ``[x, y, w, h]``, or None when the label has no geometry.
    """
    if label.bbox:
        return label.bbox
    points: list[list[float]] = []
    if label.polygons:
        points = [p for ring in label.polygons for p in ring]
    elif label.keypoints:
        points = [p for p in label.keypoints if p[2] > 0]
    if not points:
        return None
    return points_box(points)


def box_iou(a: list[float], b: list[float]) -> float:
    """Intersection over union of two boxes.

    Args:
        a: first box ``[x, y, w, h]``.
        b: second box ``[x, y, w, h]``.

    Returns:
        A value from 0 to 1 (two empty boxes at the same place count as 1).
    """
    ix = max(0.0, min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = a[2] * a[3] + b[2] * b[3] - inter
    if union <= 0:
        return 1.0 if a == b else 0.0
    return inter / union
