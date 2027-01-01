"""Whether a frame of a video is nearly equal to the last frame taken (see docs/VIDEO.md).

A still stretch of a video gives many frames that look the same. When a task made from a video asks for it,
each frame is compared with the last frame written: it is left out when almost none of the pixels of their
small grey pictures changed. The pictures are small and averaged, so the noise of the camera and of the
compression does not count; a small object that moved changes a few pixels by much, so it does.
"""

from __future__ import annotations

from typing import Any

import cv2
import numpy

SIMILAR_SIDE = 160  # pixels of the longer side of the grey picture two frames are compared on
SIMILAR_LEVEL = 24  # a pixel of that picture changed when its grey level moved by more than this (of 255)
SIMILAR_SHARE = 0.001  # nearly equal to the last frame written: at most this share of pixels changed


def signature(image: Any) -> Any:
    """Make the small grey picture two frames are compared on.

    Args:
        image: the frame (BGR, or already grey).

    Returns:
        A grey picture whose longer side has ``SIMILAR_SIDE`` pixels (the frame keeps its proportions), as
        16-bit integers so that a difference may be negative.
    """
    height, width = image.shape[:2]
    scale = SIMILAR_SIDE / max(height, width)
    size = (max(1, round(width * scale)), max(1, round(height * scale)))
    small = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
    grey = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY) if small.ndim == 3 else small
    return numpy.asarray(grey, dtype=numpy.int16)


def nearly_equal(before: Any, after: Any) -> bool:
    """Tell whether two frames are nearly equal: almost no pixel of their grey pictures changed.

    Args:
        before: the picture of the last frame written (:func:`signature`).
        after: the picture of the frame read.

    Returns:
        True when at most ``SIMILAR_SHARE`` of the pixels moved by more than ``SIMILAR_LEVEL`` grey levels
        (pictures of different sizes are never equal).
    """
    if before.shape != after.shape:
        return False
    changed = int(numpy.count_nonzero(numpy.abs(after - before) > SIMILAR_LEVEL))
    return changed <= SIMILAR_SHARE * after.size


class LastFrame:
    """The last frame written, that the next frame is compared with.

    Attributes:
        picture: the grey picture of the last frame written, else None.
    """

    def __init__(self) -> None:
        """Start with no frame written yet."""
        self.picture: Any = None

    def nearly_equal(self, image: Any) -> bool:
        """Tell whether a frame is nearly equal to the last one written; if not, it becomes the last one.

        Args:
            image: the frame (BGR), at its full size.

        Returns:
            True when it is nearly equal (it is then not written and the last frame stays as it was).
        """
        picture = signature(image)
        if self.picture is not None and nearly_equal(self.picture, picture):
            return True
        self.picture = picture
        return False

    def take(self, image: Any) -> None:
        """Make a frame the last one written.

        Args:
            image: the frame (BGR), at its full size.
        """
        self.picture = signature(image)
