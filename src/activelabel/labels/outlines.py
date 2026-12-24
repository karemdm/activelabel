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
    or bottom odd: ``ceil(p / 2)`` takes each traced point to the pixel corner on the outer side.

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

    A hole is a region of empty pixels (4-connected) that does not touch the border of the image. The rings
    keep every corner of the pixels (no simplification), so filling the rings less the holes gives the mask.

    Args:
        mask: a ``(height, width)`` boolean array.

    Returns:
        ``(polygons, holes)``: rings of relative ``[x, y]`` points (0..1).
    """
    height, width = mask.shape
    mask = numpy.asarray(mask, dtype=bool)
    count, regions = cv2.connectedComponents((~mask).astype(numpy.uint8), connectivity=4)
    border = numpy.unique(numpy.concatenate([regions[0], regions[-1], regions[:, 0], regions[:, -1]]))
    inside = numpy.isin(regions, numpy.setdiff1d(numpy.arange(1, count), border))
    return (
        [relative_ring(ring, width, height) for ring in pixel_edge_outlines(mask)],
        [relative_ring(ring, width, height) for ring in pixel_edge_outlines(inside)],
    )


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
