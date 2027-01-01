"""Small synthetic videos for tests."""

from pathlib import Path

import cv2
import numpy as np


def make_video(path: Path, frames: int = 60, fps: float = 30.0, same: bool = False) -> Path:
    """Write a 64x48 video; each frame has its own color unless ``same``. Returns the path.

    Tries mp4v in .mp4 and falls back to MJPG in .avi when the platform lacks the first codec.
    """
    for suffix, codec in ((path.suffix or ".mp4", "mp4v"), (".avi", "MJPG")):
        target = path.with_suffix(suffix)
        writer = cv2.VideoWriter(str(target), cv2.VideoWriter_fourcc(*codec), fps, (64, 48))
        if not writer.isOpened():
            continue
        for k in range(frames):
            value = 100 if same else (k * 4) % 256
            image = np.full((48, 64, 3), (value, 255 - value, (k * 7) % 256), np.uint8)
            cv2.putText(image, str(k), (2, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255, 255, 255), 1)
            writer.write(image)
        writer.release()
        return target
    raise RuntimeError("OpenCV cannot write a test video here")


def make_still_video(path: Path) -> Path:
    """Write a 20-frame MJPG video at 10 fps: a still scene, then (from frame 10) a white box in it.

    Returns the path (an ``.avi`` next to ``path``).
    """
    target = path.with_suffix(".avi")
    writer = cv2.VideoWriter(str(target), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (160, 120))
    scene = np.random.default_rng(0).integers(0, 255, (120, 160, 3), dtype=np.uint8)
    for number in range(20):
        frame = scene.copy()
        if number >= 10:
            frame[40:80, 60:100] = 255
        writer.write(frame)
    writer.release()
    return target


if __name__ == "__main__":
    import sys

    print(make_video(Path(sys.argv[1])))
