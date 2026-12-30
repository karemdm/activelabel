"""Measures of image quality and a perceptual hash for near-duplicate detection.

Metrics stored in ``ImageRecord.metrics``:

* ``brightness``: mean of the gray image (0..255).
* ``contrast``: standard deviation of the gray image.
* ``sharpness``: variance of the Laplacian of the gray image reduced to at most 512 px on its
  longest side (so the value does not depend on the resolution).
* ``colorfulness``: mean absolute difference between color channels (0 for gray images).
* ``grayscale``: 1.0 when the channels are practically equal, else 0.0.

The 64-bit perceptual hash (DCT based, hex) goes to ``ImageRecord.phash``, and the time of the measure to
``ImageRecord.measured``: a measuring of every image again (*Reanalisar*) cut short goes on with the images it
had not measured yet (#3437).
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageOps

from activelabel.core.storage import now
from activelabel.images.manifest import ImageRecord, Manifest
from activelabel.jobs.jobs import Progress

MAX_SIDE = 512
GRAYSCALE_TOLERANCE = 2.0  # mean channel difference (0..255) below which an image counts as gray
BATCH = 64  # images measured between two progress reports
SAVE_EVERY = 1024  # images measured between two writes of the manifest (it is rewritten whole)
SAVE_SECONDS = 15.0  # longest time measures wait before they are written: a stop loses little (#3437)

_HASH_SIZE = 32
_DCT = np.array(
    [
        [np.cos(np.pi * (2 * x + 1) * u / (2 * _HASH_SIZE)) for x in range(_HASH_SIZE)]
        for u in range(_HASH_SIZE)
    ]
)


def perceptual_hash(gray: np.ndarray) -> str:
    """64-bit DCT perceptual hash of a gray image (2-D array), as 16 hex digits.

    Args:
        gray: the gray image, values 0..255.

    Returns:
        The hash.
    """
    small = Image.fromarray(gray.astype(np.uint8)).resize((_HASH_SIZE, _HASH_SIZE), Image.Resampling.LANCZOS)
    pixels = np.asarray(small, dtype=np.float64)
    low = (_DCT @ pixels @ _DCT.T)[:8, :8]
    median = np.median(low.flatten()[1:])  # the DC term would dominate the median
    bits = (low.flatten() > median).astype(np.uint8)
    return f"{int(''.join(map(str, bits)), 2):016x}"


def hamming(a: str, b: str) -> int:
    """Number of different bits between two hashes.

    Args:
        a: a hash as hex digits.
        b: another hash as hex digits.

    Returns:
        The Hamming distance.
    """
    return (int(a, 16) ^ int(b, 16)).bit_count()


def measure_file(path: Path) -> tuple[dict[str, float], str]:
    """Metrics and perceptual hash of one image file.

    Args:
        path: the image file.

    Returns:
        The metrics (see the module docstring) and the perceptual hash.

    Raises:
        OSError: the file cannot be read as an image.
        ValueError: the image is damaged or has an unsupported mode.
        Image.DecompressionBombError: the image has an absurd number of pixels.
    """
    with Image.open(path) as image:
        image.draft("RGB", (MAX_SIDE * 2, MAX_SIDE * 2))
        rgb = ImageOps.exif_transpose(image).convert("RGB")
    rgb.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.BILINEAR)
    array = np.asarray(rgb, dtype=np.float64)
    gray = array @ np.array([0.299, 0.587, 0.114])
    r, g, b = array[..., 0], array[..., 1], array[..., 2]
    colorfulness = float((np.abs(r - g).mean() + np.abs(g - b).mean() + np.abs(r - b).mean()) / 3)
    laplacian = (
        -4 * gray[1:-1, 1:-1] + gray[:-2, 1:-1] + gray[2:, 1:-1] + gray[1:-1, :-2] + gray[1:-1, 2:]
        if min(gray.shape) >= 3
        else np.zeros((1, 1))
    )
    metrics = {
        "brightness": round(float(gray.mean()), 3),
        "contrast": round(float(gray.std()), 3),
        "sharpness": round(float(laplacian.var()), 3),
        "colorfulness": round(colorfulness, 3),
        "grayscale": 1.0 if colorfulness < GRAYSCALE_TOLERANCE else 0.0,
        # the mean of each channel: the hash is of the gray image, so two images that differ only in color
        # (a red and a blue background) are told apart by these (#3589)
        "red": round(float(r.mean()), 1),
        "green": round(float(g.mean()), 1),
        "blue": round(float(b.mean()), 1),
    }
    return metrics, perceptual_hash(gray)


def _measure_record(manifest: Manifest, record: ImageRecord) -> tuple[str, dict[str, Any] | None]:
    """Measure one image: ``(id, values)``, with ``values`` None when the file cannot be read.

    Args:
        manifest: images of the project (it locates the file).
        record: the image to measure.

    Returns:
        The image id and ``{"metrics", "phash", "measured"}``, or None for the values when the file is
        unreadable, damaged or too large.
    """
    try:
        metrics, phash = measure_file(manifest.file_path(record))
    except (OSError, ValueError, Image.DecompressionBombError):
        return record.id, None
    return record.id, {"metrics": metrics, "phash": phash, "measured": now()}


def _save_pending(manifest: Manifest, pending: dict[str, dict[str, Any]]) -> None:
    """Write the measures waiting in ``pending`` to the manifest and empty it.

    Args:
        manifest: images of the project.
        pending: image id -> values to store; cleared after saving (nothing happens when empty).
    """
    if pending:
        manifest.update(pending)
        pending.clear()


def to_measure(records: list[ImageRecord], recompute: bool = False, since: str = "") -> list[ImageRecord]:
    """The images a measuring has to measure.

    Args:
        records: the active images.
        recompute: measure again images that already have metrics.
        since: with ``recompute``, when it was asked: images measured since then are not measured again
            (a measuring cut short and queued again goes on, #3437); empty: all of them.

    Returns:
        The images without metrics or perceptual hash, or, with ``recompute``, those not measured since.
    """
    if recompute:
        return [r for r in records if not since or not r.measured or r.measured < since]
    return [r for r in records if not r.metrics or not r.phash]


def measure_images(
    manifest: Manifest,
    progress: Progress | None = None,
    recompute: bool = False,
    workers: int = 4,
    since: str = "",
) -> int:
    """Measure active images that have no metrics or no perceptual hash yet (all with ``recompute``).

    Results are saved every ``SAVE_EVERY`` images or ``SAVE_SECONDS`` seconds and when the run ends or is
    canceled, so a canceled or cut run keeps what it measured. Files that cannot be read (damaged, or too
    large to be safe) are skipped and stay unmeasured.

    Args:
        manifest: images of the project.
        progress: reports progress; its ``update`` raises ``Cancelled`` when the user cancels.
        recompute: measure again images that already have metrics.
        workers: threads.
        since: with ``recompute``, when the measuring was asked (:func:`to_measure`).

    Returns:
        How many images were measured.

    Raises:
        Cancelled: the user canceled (after saving what was measured).
    """
    todo = to_measure(manifest.active(), recompute, since)
    if progress:
        progress.update(done=0, total=len(todo), message="Measuring images")
    measured = 0

    pending: dict[str, dict[str, Any]] = {}
    saved_at = time.monotonic()
    try:
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="activelabel-measure") as pool:
            for start in range(0, len(todo), BATCH):
                if progress:
                    progress.check()
                chunk = todo[start : start + BATCH]
                for image_id, values in pool.map(partial(_measure_record, manifest), chunk):
                    if values is not None:
                        pending[image_id] = values
                        measured += 1
                if len(pending) >= SAVE_EVERY or time.monotonic() - saved_at >= SAVE_SECONDS:
                    _save_pending(manifest, pending)
                    saved_at = time.monotonic()
                if progress:
                    progress.update(done=min(start + BATCH, len(todo)))
    finally:
        _save_pending(manifest, pending)
    return measured
