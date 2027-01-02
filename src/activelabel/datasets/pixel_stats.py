"""The pixels of each class of a segmentation split, part by part (#978).

Computed from the polygons and the image sizes, without opening an image, by the pixel rule of the
training of a semantic segmentation model (``training.workers.common.fill_rings``): a pixel belongs to a
ring when its center lies inside it and in none of the object's holes (even-odd rule, rings joined, points
clamped to the image), an object
without a polygon is its filled box, and a later object paints over an earlier one. Per part: the share of
the pixels of each class and of the background, and a histogram of the coverage of the images (their share
that is not background). Per class: the objects that fill fewer than :data:`TINY_PIXELS` pixels, which a
model hardly learns.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Any

import numpy

from activelabel.labels.model import Label

TINY_PIXELS = 16  # an object that fills fewer pixels than this is a tiny region
BACKGROUND_HEAVY = 0.95  # above this share of background pixels a weighted loss is suggested
COVER_BINS = 10  # bars of the coverage histogram, on [0, 1]


def slots_of(parts: Mapping[str, list[str]], folds: list[list[str]] | None) -> dict[str, list[str]]:
    """The parts a report is about: the parts of a split, or its folds and its test part.

    Args:
        parts: part -> image ids.
        folds: image ids of each fold (``None`` without K-fold).

    Returns:
        slot (``train``, ``val``, ``test`` or ``fold0``...) -> image ids, in display order.
    """
    if folds is None:
        return dict(parts)
    return {**{f"fold{n}": f for n, f in enumerate(folds)}, "test": list(parts.get("test", []))}


def ring_window(rings: list[list[list[float]]], width: int, height: int) -> tuple[int, int, int, int]:
    """The pixels a set of rings can cover: the box of their points, clamped to the image.

    Args:
        rings: Rings of relative ``[x, y]`` points.
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        ``(x0, y0, x1, y1)``: the first and one past the last column and row.
    """
    xs = [min(max(p[0], 0.0), 1.0) * width for ring in rings for p in ring]
    ys = [min(max(p[1], 0.0), 1.0) * height for ring in rings for p in ring]
    return math.floor(min(xs)), math.floor(min(ys)), math.ceil(max(xs)), math.ceil(max(ys))


def fill_window(
    rings: list[list[list[float]]], width: int, height: int, holes: list[list[list[float]]] | None = None
) -> tuple[int, int, Any]:
    """The pixels whose center lies inside some ring and in no hole, inside the window of the rings.

    The same pixels as ``fill_rings`` of the training workers, computed only where the rings are. A ring loses
    only the holes that do not hold it: one whose pixels all lie in a hole is an island in that hole (painted
    there with the Brush, #4488, or read from a mask, #4513), and the holes inside it are still cut out of it,
    as the annotator draws it (``polygon_holes.js`` ``cuttingHoles``).

    Args:
        rings: Rings of relative ``[x, y]`` points (rings under 3 points fill nothing).
        width: Image width in pixels.
        height: Image height in pixels.
        holes: Rings of relative ``[x, y]`` points cut out of the filled rings (#1663); None for no hole.

    Returns:
        ``(x0, y0, mask)``: the top-left corner of the window and its boolean mask.
    """
    rings = [r for r in rings if len(r) >= 3]
    if not rings:
        return 0, 0, numpy.zeros((0, 0), dtype=bool)
    window = ring_window(rings, width, height)
    cut = [_window_mask([r], width, height, window) for r in holes or [] if len(r) >= 3]
    if not cut:
        return window[0], window[1], _window_mask(rings, width, height, window)
    mask = numpy.zeros((window[3] - window[1], window[2] - window[0]), dtype=bool)
    for ring in rings:
        part = _window_mask([ring], width, height, window)
        cutting = [hole for hole in cut if (part & ~hole).any()]  # the holes that do not hold the ring
        mask |= part & ~numpy.logical_or.reduce(cutting) if cutting else part
    return window[0], window[1], mask


def _window_mask(
    rings: list[list[list[float]]], width: int, height: int, window: tuple[int, int, int, int]
) -> Any:
    """The pixels of a window whose center lies inside some ring (each ring by the even-odd rule).

    Args:
        rings: Rings of relative ``[x, y]`` points, 3 points or more each.
        width: Image width in pixels.
        height: Image height in pixels.
        window: ``(x0, y0, x1, y1)`` in pixels.

    Returns:
        The boolean mask of the window.
    """
    x0, y0, x1, y1 = window
    mask = numpy.zeros((y1 - y0, x1 - x0), dtype=bool)
    rows = numpy.arange(y0, y1) + 0.5
    for ring in rings:
        points = numpy.clip(numpy.asarray([p[:2] for p in ring], dtype=float), 0.0, 1.0) * (width, height)
        xa, ya = points[:, 0], points[:, 1]
        xb, yb = numpy.roll(xa, -1), numpy.roll(ya, -1)
        row, edge = numpy.nonzero((ya[None, :] <= rows[:, None]) != (yb[None, :] <= rows[:, None]))
        at = xa[edge] + (rows[row] - ya[edge]) * (xb[edge] - xa[edge]) / (yb[edge] - ya[edge])
        cols = numpy.clip(numpy.ceil(at - 0.5), 0, width).astype(int) - x0
        flips = numpy.zeros((y1 - y0, x1 - x0 + 1), dtype=numpy.int64)
        numpy.add.at(flips, (row, numpy.clip(cols, 0, x1 - x0)), 1)
        mask |= numpy.cumsum(flips, axis=1)[:, : x1 - x0] % 2 == 1
    return mask


def box_window(bbox: list[float], width: int, height: int) -> tuple[int, int, Any]:
    """The pixels of a box, rounded as the training draws an object without a polygon.

    Args:
        bbox: ``[x, y, width, height]``, relative.
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        ``(x0, y0, mask)``: the top-left corner of the box in the image and its boolean mask.
    """
    x, y, w, h = bbox
    bx0, by0 = round(x * width), round(y * height)
    bx1, by1 = max(bx0, round((x + w) * width) - 1), max(by0, round((y + h) * height) - 1)
    x0, y0 = min(max(bx0, 0), width), min(max(by0, 0), height)
    x1, y1 = min(max(bx1 + 1, x0), width), min(max(by1 + 1, y0), height)
    return x0, y0, numpy.ones((y1 - y0, x1 - x0), dtype=bool)


def object_pixels(lb: Label, width: int, height: int) -> tuple[int, int, Any] | None:
    """The pixels of one object, by the rule of the training.

    Args:
        lb: The object (``polygons`` less its ``holes``, else ``bbox``).
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        ``(x0, y0, mask)`` as :func:`fill_window`, or ``None`` for an object with neither a polygon nor a box.
    """
    if any(len(r) >= 3 for r in lb.polygons or []):
        rings = [[list(p) for p in r] for r in lb.polygons or []]
        return fill_window(rings, width, height, [[list(p) for p in r] for r in lb.holes or []])
    if lb.bbox:
        return box_window(list(lb.bbox), width, height)
    return None


def image_counts(objects: list[Label], width: int, height: int, tiny: dict[str, int]) -> dict[str, int]:
    """The pixels of each class in one image; the background is what no object covers.

    Args:
        objects: The image's objects, in drawing order.
        width: Image width in pixels.
        height: Image height in pixels.
        tiny: class -> tiny regions so far; each object under :data:`TINY_PIXELS` pixels adds one.

    Returns:
        class -> pixels (``""`` is the background).
    """
    shapes = [(lb.label, s) for lb in objects if (s := object_pixels(lb, width, height)) is not None]
    for name, (_, _, mask) in shapes:
        if int(mask.sum()) < TINY_PIXELS:
            tiny[name] = tiny.get(name, 0) + 1
    drawn = [(name, x, y, m) for name, (x, y, m) in shapes if m.size]
    if not drawn:
        return {"": width * height}
    gx0, gy0 = min(d[1] for d in drawn), min(d[2] for d in drawn)
    gx1, gy1 = max(d[1] + d[3].shape[1] for d in drawn), max(d[2] + d[3].shape[0] for d in drawn)
    canvas = numpy.zeros((gy1 - gy0, gx1 - gx0), dtype=numpy.int32)  # 0: background, k: the k-th object
    for k, (_, x, y, m) in enumerate(drawn, start=1):
        window = canvas[y - gy0 : y - gy0 + m.shape[0], x - gx0 : x - gx0 + m.shape[1]]
        window[m] = k
    found = numpy.bincount(canvas.ravel(), minlength=len(drawn) + 1)
    out = {"": width * height - int(found[1:].sum())}
    for k, (name, *_rest) in enumerate(drawn, start=1):
        if found[k]:
            out[name] = out.get(name, 0) + int(found[k])
    return out


def part_figures(
    ids: list[str], labels: Mapping[str, list[Label]], sizes: Mapping[str, Any], tiny: dict[str, int]
) -> dict[str, Any]:
    """The pixel figures of one part.

    Args:
        ids: The part's image ids.
        labels: image id -> its objects.
        sizes: image id -> its record (``width``, ``height``); an image without a size is left out.
        tiny: class -> tiny regions, added to.

    Returns:
        ``images``, ``pixels``, ``background`` (share), ``classes`` (class -> share) and ``cover`` (images per
        bin of the share that is not background).
    """
    totals: dict[str, int] = {}
    cover = [0] * COVER_BINS
    images = 0
    for image_id in ids:
        record = sizes.get(image_id)
        width, height = (getattr(record, "width", 0) or 0), (getattr(record, "height", 0) or 0)
        if width <= 0 or height <= 0:
            continue
        counts = image_counts(list(labels.get(image_id, [])), width, height, tiny)
        images += 1
        for name, n in counts.items():
            totals[name] = totals.get(name, 0) + n
        share = 1 - counts.get("", 0) / (width * height)
        cover[min(int(share * COVER_BINS), COVER_BINS - 1)] += 1
    pixels = sum(totals.values())
    shares = {name: n / pixels for name, n in totals.items() if name} if pixels else {}
    return {
        "images": images,
        "pixels": pixels,
        "background": totals.get("", 0) / pixels if pixels else None,
        "classes": shares,
        "cover": cover,
    }


def pixel_stats(
    slots: Mapping[str, list[str]],
    labels: Mapping[str, list[Label]],
    sizes: Mapping[str, Any],
    classes: list[str],
) -> dict[str, Any]:
    """The pixels of each class of a segmentation split, part by part.

    Args:
        slots: part (or fold) -> image ids, as :func:`slots_of` gives them.
        labels: image id -> its objects.
        sizes: image id -> its record (``width``, ``height``).
        classes: The project's classes, in order (classes only found in the labels follow them).

    Returns:
        ``classes``, ``parts`` (slot -> :func:`part_figures`), ``background`` (share over every part),
        ``edges`` of the coverage bins, ``tiny`` (class -> regions under ``tiny_px`` pixels) and ``tiny_px``.
    """
    tiny: dict[str, int] = {}
    parts = {slot: part_figures(ids, labels, sizes, tiny) for slot, ids in slots.items()}
    found = [c for p in parts.values() for c in p["classes"] if c not in classes]
    pixels = sum(p["pixels"] for p in parts.values())
    background = sum(p["background"] * p["pixels"] for p in parts.values() if p["pixels"])
    return {
        "classes": list(classes) + list(dict.fromkeys(found)),
        "parts": parts,
        "background": background / pixels if pixels else None,
        "edges": [n / COVER_BINS for n in range(COVER_BINS + 1)],
        "tiny": tiny,
        "tiny_px": TINY_PIXELS,
    }


def pixel_warnings(report: dict[str, Any]) -> list[dict[str, Any]]:
    """A warning when the background holds nearly every pixel.

    Args:
        report: The result of :func:`pixel_stats`.

    Returns:
        A ``background_heavy`` warning with the ``share`` of the background, or nothing.
    """
    share = report.get("background")
    if share is None or share <= BACKGROUND_HEAVY:
        return []
    return [{"code": "background_heavy", "share": round(share, 4)}]
