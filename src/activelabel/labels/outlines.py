"""Outlines of the regions of a pixel mask along the pixel edges (pixel ``i`` covers ``[i, i + 1]``).

The convention of CVAT and COCO: a ring traced here and rasterized again (pycocotools, the training workers)
gives the same pixels. Used for the masks of a segmentation model and the masks CVAT keeps.
"""

from __future__ import annotations

from typing import Any

import cv2
import numpy


def pixel_edge_outlines(mask: Any) -> list[Any]:
    """Outer outlines of the regions of a boolean mask along the pixel edges, in pixels.

    OpenCV traces the centres of the border pixels. On the mask doubled in size every pixel edge lies between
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
