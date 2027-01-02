"""Outlines of the regions of a pixel mask along the pixel edges (pixel ``i`` covers ``[i, i + 1]``).

The convention of CVAT and COCO: a ring traced here and rasterized again (pycocotools, the training workers)
gives the same pixels. Used for the masks of a segmentation model, the masks CVAT keeps and the run-lengths of
COCO.
"""

from __future__ import annotations

from typing import Any

import cv2
import numpy


def pixel_edge_outlines(mask: Any) -> list[Any]:
    """Outer outlines of the regions of a boolean mask along the pixel edges, in pixels.

    OpenCV traces the centers of the border pixels. On the mask doubled in size every pixel edge lies between
    an odd and an even sub-pixel, and a border sub-pixel on the left or top of a region is even, on the right
    or bottom odd: ``ceil(p / 2)`` takes each traced point to the pixel corner on the outer side. Only the
    outermost regions are outlined.

    Args:
        mask: a boolean 2-D array.

    Returns:
        One float32 array of ``[x, y]`` pixel corners (shape ``(n, 1, 2)``) per region, without repeated
        consecutive points.
    """
    doubled = numpy.repeat(numpy.repeat(mask.astype(numpy.uint8), 2, axis=0), 2, axis=1)
    found, _ = cv2.findContours(doubled, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    outlines = []
    for contour in found:
        corners = (contour.reshape(-1, 2) + 1) // 2
        keep = numpy.any(corners != numpy.roll(corners, 1, axis=0), axis=1)
        corners = corners[keep] if keep.any() else corners[:1]
        outlines.append(corners.astype(numpy.float32).reshape(-1, 1, 2))
    return outlines


def mask_rings(mask: Any) -> tuple[list[list[list[float]]], list[list[list[float]]]]:
    """The outlines of the regions of a mask and of their holes, along the pixel edges.

    A region is a 4-connected set of full pixels, a hole a 4-connected set of empty pixels that does not touch
    the border of the image; each is one plain ring, its outer outline, with every corner of its pixels (no
    simplification). A region inside a hole is an island (#4513): filled by the nesting rule of the
    application (a ring loses the holes that do not hold it, ``datasets/pixel_stats.py`` ``fill_window``),
    the rings and holes give the mask, and no ring touches itself where two regions meet at a corner.

    Args:
        mask: a ``(height, width)`` boolean array.

    Returns:
        ``(polygons, holes)``: rings of relative ``[x, y]`` points (0..1).
    """
    height, width = mask.shape
    mask = numpy.asarray(mask, dtype=bool)
    full, filled, full_stats, _ = cv2.connectedComponentsWithStats(mask.astype(numpy.uint8), connectivity=4)
    count, empty, stats, _ = cv2.connectedComponentsWithStats((~mask).astype(numpy.uint8), connectivity=4)
    border = numpy.unique(numpy.concatenate([empty[0], empty[-1], empty[:, 0], empty[:, -1]]))
    polygons = [region_ring(filled, full_stats, region, width, height) for region in range(1, full)]
    holes = [
        region_ring(empty, stats, region, width, height)
        for region in numpy.setdiff1d(numpy.arange(1, count), border)
    ]
    return polygons, holes


def region_ring(regions: Any, stats: Any, region: int, width: int, height: int) -> list[list[float]]:
    """The outer outline of one 4-connected region of a labelled image, as a ring of relative points.

    Args:
        regions: the labels of ``cv2.connectedComponentsWithStats``.
        stats: its statistics (the box of each region in the first four columns).
        region: the label of the region.
        width: width of the image in pixels.
        height: height of the image in pixels.

    Returns:
        ``[x, y]`` points divided by the width and height, rounded to six decimals.
    """
    x, y, w, h = (int(v) for v in stats[region][:4])
    ring = pixel_edge_outlines(regions[y : y + h, x : x + w] == region)[0].reshape(-1, 2) + (x, y)
    return relative_ring(ring, width, height)


def relative_ring(outline: Any, width: int, height: int) -> list[list[float]]:
    """An outline in pixels as a ring of relative points.

    Args:
        outline: ``[x, y]`` pixel corners, any shape whose last axis is 2.
        width: width of the image in pixels.
        height: height of the image in pixels.

    Returns:
        The ``[x, y]`` points divided by the width and height, rounded to six decimals.
    """
    return [[round(float(x) / width, 6), round(float(y) / height, 6)] for x, y in outline.reshape(-1, 2)]
