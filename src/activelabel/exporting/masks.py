"""Pixel masks of objects with holes, for the formats whose polygon cannot carry a hole (#1663).

A polygon with holes is written as the pixels it covers: an uncompressed run-length in COCO, a ``mask`` shape
in CVAT. The pixels are those of the training masks (pixel ``i`` covers ``[i, i + 1]``, see
:func:`activelabel.datasets.pixel_stats.fill_window`), so the export and the training see the same object.
A CVAT mask is read back as rings along the pixel edges (:func:`mask_rings`): rasterized again, they give the
same pixels.
"""

from __future__ import annotations

from typing import Any

import cv2
import numpy

from activelabel.datasets.pixel_stats import fill_window
from activelabel.labels.model import Label
from activelabel.labels.outlines import pixel_edge_outlines


def label_mask(label: Label, width: int, height: int) -> Any:
    """The pixels an object's polygons cover, less its holes, on the whole image.

    Args:
        label: the object, with relative geometry.
        width: width of the image in pixels.
        height: height of the image in pixels.

    Returns:
        A ``(height, width)`` boolean array.
    """
    mask = numpy.zeros((height, width), dtype=bool)
    x0, y0, window = fill_window(label.polygons or [], width, height, label.holes)
    rows, cols = window.shape
    mask[y0 : y0 + rows, x0 : x0 + cols] = window
    return mask


def run_lengths(values: Any) -> list[int]:
    """The run lengths of a flat boolean array, starting with a run of ``False`` (0 when it starts ``True``).

    Args:
        values: a 1-D boolean array.

    Returns:
        The lengths of the runs, alternately ``False`` and ``True``; ``[]`` for an empty array.
    """
    flat = numpy.asarray(values, dtype=bool)
    if not flat.size:
        return []
    changes = numpy.flatnonzero(flat[1:] != flat[:-1]) + 1
    counts = numpy.diff(numpy.concatenate(([0], changes, [flat.size]))).tolist()
    return [0, *counts] if flat[0] else counts


def coco_rle(mask: Any) -> dict[str, Any]:
    """The uncompressed COCO run-length of a mask (what pycocotools reads with ``frPyObjects``).

    Args:
        mask: a ``(height, width)`` boolean array.

    Returns:
        ``{"counts": [...], "size": [height, width]}``, the runs taken column by column.
    """
    height, width = mask.shape
    return {"counts": run_lengths(numpy.asarray(mask).flatten(order="F")), "size": [height, width]}


def cvat_mask_points(label: Label, width: int, height: int) -> list[float] | None:
    """The ``points`` of the CVAT ``mask`` shape of an object: its pixels less its holes.

    CVAT keeps a mask as the run lengths of its box, row by row and starting with a run of empty pixels,
    followed by the box ``left, top, right, bottom`` (the last column and row included).

    Args:
        label: the object, with relative geometry.
        width: width of the frame in pixels.
        height: height of the frame in pixels.

    Returns:
        The points, or None when the object covers no pixel.
    """
    x0, y0, window = fill_window(label.polygons or [], width, height, label.holes)
    rows, cols = numpy.nonzero(window)
    if not rows.size:
        return None
    top, bottom, left, right = int(rows.min()), int(rows.max()), int(cols.min()), int(cols.max())
    runs = run_lengths(window[top : bottom + 1, left : right + 1].ravel())
    return [float(v) for v in [*runs, x0 + left, y0 + top, x0 + right, y0 + bottom]]


def cvat_mask_rings(
    points: list[float], width: int, height: int
) -> tuple[list[list[list[float]]], list[list[list[float]]]]:
    """The rings and holes of a CVAT ``mask`` shape (see :func:`cvat_mask_points`).

    Args:
        points: the run lengths followed by ``left, top, right, bottom`` in pixels.
        width: width of the frame in pixels.
        height: height of the frame in pixels.

    Returns:
        ``(polygons, holes)`` as rings of relative ``[x, y]`` points; both empty for a mask without pixels or
        one that does not fit its box.
    """
    if not cvat_mask_fits(points):
        return [], []
    left, top, right, bottom = (int(round(v)) for v in points[-4:])
    cols, rows = right - left + 1, bottom - top + 1
    runs = [int(round(v)) for v in points[:-4]]
    flat = numpy.repeat(numpy.arange(len(runs)) % 2 == 1, runs)
    mask = numpy.zeros((height, width), dtype=bool)
    box = mask[max(top, 0) : bottom + 1, max(left, 0) : right + 1]
    box[:] = flat.reshape(rows, cols)[max(-top, 0) :, max(-left, 0) :][: box.shape[0], : box.shape[1]]
    return mask_rings(mask)


def cvat_mask_fits(points: list[float]) -> bool:
    """Whether the points of a CVAT ``mask`` shape are a mask with some pixel (see :func:`cvat_mask_points`).

    Args:
        points: the run lengths followed by ``left, top, right, bottom`` in pixels.

    Returns:
        True when the runs fill the box exactly and some run of pixels is not empty.
    """
    if len(points) < 5:
        return False
    left, top, right, bottom = (int(round(v)) for v in points[-4:])
    runs = [int(round(v)) for v in points[:-4]]
    size = (right - left + 1) * (bottom - top + 1)
    return right >= left and bottom >= top and min(runs) >= 0 and sum(runs) == size and sum(runs[1::2]) > 0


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
        [_relative(ring, width, height) for ring in pixel_edge_outlines(mask)],
        [_relative(ring, width, height) for ring in pixel_edge_outlines(inside)],
    )


def _relative(outline: Any, width: int, height: int) -> list[list[float]]:
    """An outline in pixels as a ring of relative points.

    Args:
        outline: ``[x, y]`` pixel corners, any shape whose last axis is 2.
        width: width of the image in pixels.
        height: height of the image in pixels.

    Returns:
        The ``[x, y]`` points divided by the width and height, rounded to six decimals.
    """
    return [[round(float(x) / width, 6), round(float(y) / height, 6)] for x, y in outline.reshape(-1, 2)]
