"""Preview of the augmentation (#966): ``python augment_preview.py spec.json``.

Draws a few random variants of one training image with the techniques a run would apply, through the same
functions as the training workers (``augment.py``, with the targets of ``detection.py`` and the class masks
of ``segmentation.py``), and the labels moved with them: boxes, instance masks, class masks and keypoints.
Each keypoint keeps the colour of its index, so a horizontal flip that swaps the left/right pairs shows.
Standalone like the workers: it runs in the training environment, outside the queue, and trains nothing.

Spec: ``kind`` (a kind of task), ``item`` (the item of a run's spec: ``path`` and ``objects``), ``classes``,
``num_keypoints``, ``augmentations`` (resolved), ``image_size`` and ``resize`` (the input of a classifier),
``count``, ``seed``, ``max_side`` and ``output_dir``.

Output: a ``done`` event whose ``results`` are ``{"files", "objects", "skipped"}``: the JPEG files written to
``output_dir`` (the first is the image unchanged), the objects left in each (None for a classifier or a
class mask), and the techniques a single
image cannot show (they mix two images of a batch).
"""

from __future__ import annotations

import colorsys
import json
import os
import random
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch
from PIL import Image, ImageDraw, ImageOps
from torchvision import transforms

try:
    from activelabel.training.workers import augment, fitting, parent_watch
    from activelabel.training.workers.common import SpecError, run
    from activelabel.training.workers.detection_data import build_target
    from activelabel.training.workers.segmentation_data import rasterize_mask
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import augment  # type: ignore[no-redef]
    import fitting  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    from common import SpecError, run  # type: ignore[no-redef]
    from detection_data import build_target  # type: ignore[no-redef]
    from segmentation_data import rasterize_mask  # type: ignore[no-redef]

Array = Any
KINDS = ("classification", "regression", "detection", "instance", "keypoints", "semantic")
OBJECT_KINDS = ("detection", "instance", "keypoints")
REQUIRED = ("kind", "item", "classes", "augmentations", "count", "seed", "output_dir")
MAX_COUNT = 12
MASK_ALPHA = 110  # of 255: how strongly a mask tints the photo
QUALITY = 85


def load_spec(path: str | Path) -> dict[str, Any]:
    """Read and check the preview spec.

    Args:
        path: Path of the spec file.

    Returns:
        The spec as a dict.

    Raises:
        SpecError: a missing key, an unknown kind or a count out of range.
    """
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    for key in REQUIRED:
        if key not in spec:
            raise SpecError(f"The preview spec has no '{key}'.")
    if spec["kind"] not in KINDS:
        raise SpecError(f"Unknown kind of task '{spec['kind']}'.")
    if not 1 <= int(spec["count"]) <= MAX_COUNT:
        raise SpecError(f"The preview draws from 1 to {MAX_COUNT} variants.")
    return spec


def colour(index: int, total: int) -> tuple[int, int, int]:
    """A colour of its own for each index (evenly spread hues).

    Args:
        index: Index of the class or keypoint.
        total: How many there are.

    Returns:
        The RGB colour.
    """
    red, green, blue = colorsys.hsv_to_rgb((index / max(total, 1)) % 1.0, 0.85, 1.0)
    return round(red * 255), round(green * 255), round(blue * 255)


def shrink(image: Any, max_side: int) -> tuple[Any, float]:
    """The image no larger than ``max_side`` on its longer side.

    Args:
        image: PIL image.
        max_side: Longest side of the picture shown.

    Returns:
        ``(image, scale)``: the smaller image and the factor its coordinates were multiplied by.
    """
    scale = min(1.0, max_side / max(image.size))
    if scale >= 1.0:
        return image, 1.0
    size = (max(1, round(image.width * scale)), max(1, round(image.height * scale)))
    return image.resize(size, Image.Resampling.BILINEAR), scale


def tint(image: Any, mask: Array, rgb: tuple[int, int, int]) -> Any:
    """The image with the pixels of a mask tinted by a colour.

    Args:
        image: RGB PIL image (already at the size shown).
        mask: Boolean or 0/1 array of the image before it was shrunk.
        rgb: The colour.

    Returns:
        The tinted image.
    """
    alpha = Image.fromarray((np.asarray(mask) > 0).astype(np.uint8) * MASK_ALPHA)
    alpha = alpha.resize(image.size, Image.Resampling.NEAREST)
    return Image.composite(Image.new("RGB", image.size, rgb), image, alpha)


def draw_objects(image: Any, target: dict[str, Array], classes: int, max_side: int) -> Any:
    """The picture of an augmented detection target: masks, boxes and keypoints over the photo.

    Args:
        image: RGB PIL image the target is in.
        target: ``boxes`` (N, 4) in pixels, ``labels`` (N,) = class + 1, maybe ``masks`` and ``keypoints``.
        classes: How many classes the project has (for the colours).
        max_side: Longest side of the picture.

    Returns:
        The picture.
    """
    shown, scale = shrink(image, max_side)
    labels = [int(v) - 1 for v in target["labels"]]
    for mask, label in zip(target.get("masks", []), labels, strict=False):
        shown = tint(shown, mask, colour(label, classes))
    pen = ImageDraw.Draw(shown)
    width = max(1, round(max(shown.size) / 200))
    for box, label in zip(target["boxes"], labels, strict=True):
        pen.rectangle([float(v) * scale for v in box], outline=colour(label, classes), width=width)
    points = target.get("keypoints")
    if points is not None:
        radius = width + 2
        for pose in points:
            for index, (x, y, visible) in enumerate(pose):
                if visible > 0:
                    x, y = float(x) * scale, float(y) * scale
                    box = [x - radius, y - radius, x + radius, y + radius]
                    pen.ellipse(box, fill=colour(index, len(pose)), outline=(0, 0, 0))
    return shown


def draw_classes(image: Any, mask: Any, classes: int, max_side: int) -> Any:
    """The picture of an augmented class mask over its photo (semantic segmentation).

    Args:
        image: RGB PIL image.
        mask: PIL class mask of the same size (0 is the background).
        classes: How many classes the project has.
        max_side: Longest side of the picture.

    Returns:
        The picture.
    """
    shown, _ = shrink(image, max_side)
    values = np.asarray(mask)
    for value in sorted(int(v) for v in np.unique(values) if v):
        shown = tint(shown, values == value, colour(value - 1, classes))
    return shown


def classification_picture(image: Any, spec: dict[str, Any], entries: list[dict[str, Any]]) -> Any:
    """What a classifier is given: the training transform, back as a picture (mean 0, spread 1).

    Args:
        image: RGB PIL image.
        spec: The preview spec (``image_size`` and ``resize``).
        entries: The techniques (none for the unchanged image).

    Returns:
        The picture, ``image_size`` square.
    """
    size = int(spec.get("image_size") or 224)
    fit = fitting.Fit(size, str(spec.get("resize") or fitting.LEGACY_RESIZE))
    tensor = augment.classification_transform(entries, size, (0.0, 0.0, 0.0), (1.0, 1.0, 1.0), fit)(image)
    return transforms.ToPILImage()(tensor.clamp(0.0, 1.0))


def variant(
    image: Any, spec: dict[str, Any], entries: list[dict[str, Any]], seed: int
) -> tuple[Any, int | None]:
    """One augmented picture with its labels drawn.

    Args:
        image: RGB PIL image (EXIF rotation applied).
        spec: The preview spec.
        entries: The techniques (none for the unchanged image).
        seed: Seed of this variant (Python's and torch's random sources).

    Returns:
        ``(picture, objects left in it)``; None instead of a count for the kinds without objects.
    """
    rng = random.Random(seed)
    random.seed(seed)
    torch.manual_seed(seed)
    kind, max_side, classes = spec["kind"], int(spec.get("max_side") or 384), len(spec["classes"])
    if kind in OBJECT_KINDS:
        target = build_target(
            spec["item"], image.width, image.height, kind, int(spec.get("num_keypoints") or 0)
        )
        if entries:
            image, target = augment.augment_objects(image, target, entries, rng)
        return draw_objects(image, target, classes, max_side), len(target["labels"])
    if kind == "semantic":
        mask = rasterize_mask(spec["item"].get("objects") or [], image.width, image.height, spec["classes"])
        if entries:
            image, mask = augment.augment_pair(image, mask, entries, rng)
        return draw_classes(image, mask, classes, max_side), None
    picture = classification_picture(image, spec, [e for e in entries if e["name"] not in augment.MIXES])
    return shrink(picture, max_side)[0], None


def preview(spec: dict[str, Any]) -> dict[str, Any]:
    """Write the unchanged picture and ``count`` augmented ones.

    Args:
        spec: The preview spec (:func:`load_spec`).

    Returns:
        ``{"files", "objects", "skipped"}``.

    Raises:
        augment.AugmentError: a technique the kind's worker cannot apply.
    """
    entries = list(spec["augmentations"])
    if spec["kind"] not in ("classification", "regression"):
        augment.check_objects(entries)
    out = Path(spec["output_dir"])
    out.mkdir(parents=True, exist_ok=True)
    with Image.open(spec["item"]["path"]) as opened:
        image = (ImageOps.exif_transpose(opened) or opened).convert("RGB")
    files, objects = [], []
    for index in range(int(spec["count"]) + 1):
        picture, kept = variant(image, spec, entries if index else [], int(spec["seed"]) + index)
        name = f"variant_{index}.jpg"
        picture.save(out / name, quality=QUALITY)
        files.append(name)
        objects.append(kept)
    return {
        "files": files,
        "objects": objects,
        "skipped": [e["name"] for e in entries if e["name"] in augment.MIXES],
    }


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    return run(argv, load_spec, preview)


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
