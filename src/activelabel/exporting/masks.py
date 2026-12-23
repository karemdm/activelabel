"""Pixel masks of objects with holes, for the formats whose polygon cannot carry a hole (#1663).

A polygon with holes is written as the pixels it covers: an uncompressed run-length in COCO. The pixels are
those of the training masks (pixel ``i`` covers ``[i, i + 1]``, see
:func:`activelabel.datasets.pixel_stats.fill_window`), so the export and the training see the same object.
"""

from __future__ import annotations

from typing import Any

import numpy

from activelabel.datasets.pixel_stats import fill_window
from activelabel.labels.model import Label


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
