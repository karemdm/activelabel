"""A small square mask of an object's rings less its holes, to compare objects by their overlap.

The rings are filled with Pillow on a square of ``size`` pixels per side. Each ring loses only the holes that
do not hold it: a ring whose pixels all lie in a hole is an island in that hole (#4488, #4513), the rule of
the pixel masks of the application (``datasets/pixel_stats.py`` ``fill_window``) and of the annotator
(``polygon_holes.js`` ``cuttingHoles``).
"""

from __future__ import annotations

from typing import Any

import numpy
from PIL import Image, ImageDraw


def _ring_pixels(ring: list[list[float]], size: int) -> Any:
    """The pixels one ring covers on the square.

    Args:
        ring: relative ``[x, y]`` points, 3 or more.
        size: pixels per side.

    Returns:
        A ``(size, size)`` boolean array.
    """
    image = Image.new("1", (size, size), 0)
    ImageDraw.Draw(image).polygon([(p[0] * size, p[1] * size) for p in ring], fill=1)
    return numpy.asarray(image, dtype=bool)


def ring_mask(polygons: list[list[list[float]]], holes: list[list[list[float]]] | None, size: int) -> Any:
    """The pixels of the rings of an object less its holes, on a ``size`` square.

    Args:
        polygons: rings of relative ``[x, y]`` points (rings under 3 points fill nothing).
        holes: rings of relative ``[x, y]`` points cut out of them (``None``: no hole).
        size: pixels per side.

    Returns:
        A ``(size, size)`` uint8 array, 255 inside and 0 outside.
    """
    cut = [_ring_pixels(hole, size) for hole in holes or [] if len(hole) >= 3]
    mask = numpy.zeros((size, size), dtype=bool)
    for ring in polygons:
        if len(ring) < 3:
            continue
        part = _ring_pixels(ring, size)
        cutting = [hole for hole in cut if (part & ~hole).any()]  # the holes that do not hold the ring
        mask |= part & ~numpy.logical_or.reduce(cutting) if cutting else part
    return mask.astype(numpy.uint8) * 255
