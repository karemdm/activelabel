"""Outlines of the regions of a pixel mask along the pixel edges (pixel ``i`` covers ``[i, i + 1]``).

The convention of CVAT and COCO: a ring traced here and rasterized again (pycocotools, the training workers)
gives the same pixels. Used for the masks of a segmentation model, the masks CVAT keeps and the run-lengths of
COCO.
"""

from __future__ import annotations

from typing import Any

import cv2
import numpy


def pixel_edge_outlines(mask: Any, nested: bool = False) -> list[Any]:
    """Outer outlines of the regions of a boolean mask along the pixel edges, in pixels.

    OpenCV traces the centers of the border pixels. On the mask doubled in size every pixel edge lies between
    an odd and an even sub-pixel, and a border sub-pixel on the left or top of a region is even, on the right
    or bottom odd: ``ceil(p / 2)`` takes each traced point to the pixel corner on the outer side.

    Args:
        mask: a boolean 2-D array.
        nested: also outline the regions inside a hole of another region (#4313): the contours on the top
            level of OpenCV's two-level hierarchy are the outer borders of all the regions. False keeps the
            outermost regions only.

    Returns:
        One float32 array of ``[x, y]`` pixel corners (shape ``(n, 1, 2)``) per region, without repeated
        consecutive points.
    """
    doubled = numpy.repeat(numpy.repeat(mask.astype(numpy.uint8), 2, axis=0), 2, axis=1)
    mode = cv2.RETR_CCOMP if nested else cv2.RETR_EXTERNAL
    found, hierarchy = cv2.findContours(doubled, mode, cv2.CHAIN_APPROX_SIMPLE)
    outlines = []
    for at, contour in enumerate(found):
        if hierarchy[0][at][3] >= 0:
            continue
        corners = (contour.reshape(-1, 2) + 1) // 2
        keep = numpy.any(corners != numpy.roll(corners, 1, axis=0), axis=1)
        corners = corners[keep] if keep.any() else corners[:1]
        outlines.append(corners.astype(numpy.float32).reshape(-1, 1, 2))
    return outlines


def mask_rings(mask: Any) -> tuple[list[list[list[float]]], list[list[list[float]]]]:
    """The outlines of the regions of a mask and of their holes, along the pixel edges.

    A hole is a region of empty pixels (4-connected) that does not touch the border of the image. The rings
    keep every corner of the pixels (no simplification), so filling the rings less the holes gives the mask.
    A region inside a hole is a ring of its own, and the hole around it is one ring that goes round the
    region too (:func:`hole_ring`), so taking the holes out does not take that region out (#4313).

    Args:
        mask: a ``(height, width)`` boolean array.

    Returns:
        ``(polygons, holes)``: rings of relative ``[x, y]`` points (0..1).
    """
    height, width = mask.shape
    mask = numpy.asarray(mask, dtype=bool)
    count, regions, stats, _ = cv2.connectedComponentsWithStats((~mask).astype(numpy.uint8), connectivity=4)
    border = numpy.unique(numpy.concatenate([regions[0], regions[-1], regions[:, 0], regions[:, -1]]))
    holes = []
    for region in numpy.setdiff1d(numpy.arange(1, count), border):
        x, y, w, h = (int(v) for v in stats[region][:4])
        ring = hole_ring(regions[y : y + h, x : x + w] == region)
        holes.append([[round((px + x) / width, 6), round((py + y) / height, 6)] for px, py in ring])
    return [relative_ring(ring, width, height) for ring in pixel_edge_outlines(mask, nested=True)], holes


def hole_ring(hole: Any) -> list[list[float]]:
    """One ring for a hole, going round the regions inside it too, in pixels of the hole's window.

    The ring is the outer outline of the hole joined by zero-width bridges to the outer outlines of what the
    hole encloses, each wound the other way (:func:`bridged`, as ``merge_shape`` of the YOLO export joins an
    object's holes): filled by the even-odd or the non-zero rule, it covers the pixels of the hole only.

    Args:
        hole: a boolean array, True on the pixels of one 4-connected empty region, its bounding box.

    Returns:
        ``[x, y]`` pixel corners relative to the window.
    """
    padded = numpy.pad(hole, 1)
    count, regions = cv2.connectedComponents((~padded).astype(numpy.uint8), connectivity=4)
    enclosed = (regions != regions[0, 0]) & ~padded
    ring = pixel_edge_outlines(padded)[0].reshape(-1, 2)
    for inner in pixel_edge_outlines(enclosed) if count > 2 else []:
        ring = bridged(ring, inner.reshape(-1, 2))
    return (ring - 1.0).tolist()


def bridged(ring: Any, inner: Any) -> Any:
    """One ring through ``ring`` and ``inner``, joined by a zero-width bridge at their closest points.

    The path goes along the bridge, round ``inner`` wound against ``ring`` and back along the same bridge,
    so the bridge adds no area and ``inner`` is cut out of ``ring`` by the even-odd and non-zero rules.

    Args:
        ring: ``(n, 2)`` array of ``[x, y]`` points.
        inner: ``(m, 2)`` array of ``[x, y]`` points inside ``ring``.

    Returns:
        The ``(n + m + 2, 2)`` float array of the joined ring.
    """
    ring, inner = numpy.asarray(ring, dtype=float), numpy.asarray(inner, dtype=float)
    if (cv2.contourArea(ring.astype(numpy.float32), True) > 0) == (
        cv2.contourArea(inner.astype(numpy.float32), True) > 0
    ):
        inner = inner[::-1]
    gaps = ((ring[:, None, :] - inner[None, :, :]) ** 2).sum(axis=2)
    i, j = numpy.unravel_index(int(gaps.argmin()), gaps.shape)
    return numpy.concatenate([ring[: i + 1], inner[j:], inner[: j + 1], ring[i:]])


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
