"""A mask of click-to-segment as polygons (#1665): one object per separate part, with its holes.

The annotator keeps polygons, which CVAT, the exports and the training read. Each separate part (8-connected
pixels) of the chosen mask becomes one object: its outline along the pixel edges (the convention of
:func:`activelabel.labels.outlines.pixel_edge_outlines`, so the polygon covers the same pixels) and the
outlines of the empty regions inside it as holes. Specks smaller than :data:`MIN_PART` of the image are left
out (a click on a textured object often leaves a few pixels apart), and so are holes under :data:`MIN_HOLE`.
Each object is simplified (Douglas-Peucker) with one tolerance, a share of the perimeter of its outline (the
annotator lets the person change the share) and at least :data:`LEAST_TOLERANCE`: its holes take the
tolerance of the outline around them, so a small hole keeps a few vertices (or goes, when fewer than three
are left) instead of one at every pixel corner, and a small part keeps few vertices too (#3695).
"""

from __future__ import annotations

from typing import Any

import cv2
import numpy as np

from activelabel.labels.outlines import pixel_edge_outlines
from activelabel.preannotate.run import decode_mask

#: Smallest part kept, as a share of the image.
MIN_PART = 0.0005
#: Smallest hole kept, in pixels of the mask.
MIN_HOLE = 4.0
#: Default simplification, as a share of the perimeter of an outline.
SIMPLIFY = 0.004
#: Smallest tolerance of a simplified outline, in pixels of the mask (often smaller than the image).
LEAST_TOLERANCE = 1.0
#: Largest mask accepted, in pixels (the worker sends masks subsampled to at most a few megapixels).
MAX_PIXELS = 40_000_000
Ring = list[list[float]]


def tolerance_of(outline: Any, simplify: float) -> float:
    """The tolerance an object is simplified with: a share of the perimeter of its outline.

    Args:
        outline: ``(n, 1, 2)`` float32 pixel corners of the outer ring.
        simplify: tolerance as a share of the perimeter (0 keeps the outlines as traced).

    Returns:
        The tolerance in pixels of the mask, at least :data:`LEAST_TOLERANCE`; 0 when ``simplify`` is 0.
    """
    if simplify <= 0:
        return 0.0
    return max(LEAST_TOLERANCE, simplify * cv2.arcLength(outline, True))


def _ring(outline: Any, tolerance: float, width: int, height: int) -> Ring | None:
    """An outline simplified and made relative.

    Args:
        outline: ``(n, 1, 2)`` float32 pixel corners.
        tolerance: tolerance in pixels of the mask (0 keeps the outline as traced).
        width: width of the mask.
        height: height of the mask.

    Returns:
        ``[[x, y], ...]`` relative to the mask (at least 3 points), or None for a degenerate one.
    """
    if tolerance > 0:
        outline = cv2.approxPolyDP(outline, tolerance, True)
    points = outline.reshape(-1, 2)
    if len(points) < 3:
        return None
    return [[round(float(x) / width, 6), round(float(y) / height, 6)] for x, y in points]


def _holes(part: np.ndarray, tolerance: float) -> list[Ring]:
    """The holes of one part: its empty regions that do not touch the border of the image.

    Args:
        part: boolean mask of the part.
        tolerance: the tolerance of the outline of the part, in pixels of the mask.

    Returns:
        The rings of the holes, relative (a hole left with fewer than three vertices is dropped).
    """
    height, width = part.shape
    count, regions = cv2.connectedComponents((~part).astype(np.uint8), connectivity=4)
    border = set(np.unique(np.concatenate([regions[0], regions[-1], regions[:, 0], regions[:, -1]])).tolist())
    holes = []
    for k in range(1, count):
        region = regions == k
        if k in border or region.sum() < MIN_HOLE:
            continue
        for outline in pixel_edge_outlines(region):
            ring = _ring(outline, tolerance, width, height)
            if ring is not None:
                holes.append(ring)
    return holes


def mask_objects(mask: np.ndarray, simplify: float = SIMPLIFY) -> list[dict[str, Any]]:
    """The objects of a mask: one per separate part, largest first.

    Args:
        mask: ``(height, width)`` boolean array.
        simplify: tolerance as a share of the perimeter of each object's outline (0 keeps the outlines
            as traced).

    Returns:
        ``[{"polygons": [ring], "holes": [rings], "bbox": [x, y, w, h], "area": share}]``, relative to the
        mask; empty when nothing is left.
    """
    mask = np.asarray(mask, dtype=bool)
    height, width = mask.shape
    count, parts = cv2.connectedComponents(mask.astype(np.uint8), connectivity=8)
    out = []
    for k in range(1, count):
        part = parts == k
        area = int(part.sum())
        if area < max(2.0, MIN_PART * width * height):
            continue
        outline = max(pixel_edge_outlines(part), key=cv2.contourArea)
        tolerance = tolerance_of(outline, simplify)
        ring = _ring(outline, tolerance, width, height)
        if ring is None:
            continue
        xs, ys = [p[0] for p in ring], [p[1] for p in ring]
        out.append(
            {
                "polygons": [ring],
                "holes": _holes(part, tolerance),
                "bbox": [round(v, 6) for v in (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))],
                "area": round(area / (width * height), 6),
            }
        )
    return sorted(out, key=lambda item: -item["area"])


def rle_objects(mask: dict[str, Any], simplify: float = SIMPLIFY) -> list[dict[str, Any]]:
    """The objects of a run-length mask (the form the worker sends, see :func:`mask_objects`).

    Args:
        mask: ``{"size": [height, width], "counts": [run lengths]}``.
        simplify: tolerance as a share of the perimeter of each object's outline.

    Returns:
        The objects of :func:`mask_objects`.

    Raises:
        ValueError: for anything that is not a run-length mask of a sensible size.
    """
    try:
        height, width = (int(v) for v in mask["size"])
        if not (0 < height and 0 < width and height * width <= MAX_PIXELS):
            raise ValueError("A mask has no sensible size.")
        array = decode_mask({"size": [height, width], "counts": [int(c) for c in mask["counts"]]})
    except (KeyError, TypeError) as exc:
        raise ValueError("Not a run-length mask.") from exc
    return mask_objects(array, simplify)
