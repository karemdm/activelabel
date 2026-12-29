"""The images and masks of the semantic segmentation worker (``segmentation.py``).

The masks are drawn from the polygons of the objects (a box without polygon is a filled rectangle; 0 is
the background and class ``i`` is ``i + 1``), the images and masks resized together, the pixels of each
class counted for the class weights, and the dataset and its loader built with the sampling of the spec.

Pixels outside the photo (the letterbox bands, the corners a rotation uncovers) are ``IGNORE`` in the mask
(#2847): they are not background, so the loss, the class counts and the metrics leave them out.
"""

from __future__ import annotations

from typing import Any

import numpy
import torch
from PIL import Image, ImageOps
from torch.utils.data import DataLoader

try:
    from activelabel.training.workers import augment, options
    from activelabel.training.workers.common import SpecError, fill_rings
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import augment  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    from common import SpecError, fill_rings  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting, sampling_weights
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import sampling_weights  # type: ignore[no-redef]


MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)
EXIF_ORIENTATION = 0x0112  # the EXIF tag with the orientation of the photo
TRANSPOSED_ORIENTATIONS = (5, 6, 7, 8)  # the orientations that swap width and height
PIXEL_COUNT_SIDE = 256  # longest side of the masks drawn to count the pixels of each class
IGNORE = 255  # mask value of the pixels outside the photo (``ignore_index`` of the loss); classes stop at 254


def class_id(label: Any, classes: list[str]) -> int:
    """Mask value of an object: its class index + 1 (0 is the background).

    Args:
        label: Class name, or index into ``classes``.
        classes: The project's classes (without the background).

    Returns:
        The mask value, from 1.

    Raises:
        SpecError: unknown class.
    """
    if isinstance(label, str):
        if label not in classes:
            raise SpecError(f"Unknown class '{label}'.")
        return classes.index(label) + 1
    index = int(label)
    if not 0 <= index < len(classes):
        raise SpecError(f"Class index {index} is out of range.")
    return index + 1


def _has_polygons(obj: dict[str, Any]) -> bool:
    """Whether ``obj`` has at least one ring with three or more points.

    Args:
        obj: Spec object with optional ``polygons``.

    Returns:
        True when it has a usable polygon.
    """
    return any(len(ring) >= 3 for ring in obj.get("polygons") or [])


def count_box_only(parts: dict[str, list[dict[str, Any]]]) -> int:
    """Objects that have a box but no polygon (they are drawn as filled rectangles).

    Args:
        parts: The spec parts: image items by part name.

    Returns:
        The number of such objects over all parts.
    """
    return sum(
        1
        for items in parts.values()
        for item in items
        for obj in item.get("objects") or []
        if not _has_polygons(obj) and obj.get("bbox")
    )


def rasterize_mask(objects: list[dict[str, Any]], width: int, height: int, classes: list[str]) -> Any:
    """Class mask (PIL ``L``, 0 = background) of the objects; later objects paint over earlier ones.

    Every ring of an object is filled with its class (rings are not treated as holes), less the object's
    ``holes``, by the pixel-edge convention of ``common.fill_rings``. An object without a usable polygon is
    drawn as its filled bounding box; one with neither is skipped.

    Args:
        objects: Spec objects (``label``, ``polygons``, ``holes`` and ``bbox``, relative coordinates).
        width: Image width in pixels.
        height: Image height in pixels.
        classes: The project's classes (without the background).

    Returns:
        The PIL ``L`` mask.

    Raises:
        SpecError: An object has an unknown class.
    """
    mask = numpy.zeros((height, width), dtype="uint8")
    for obj in objects:
        value = class_id(obj["label"], classes)
        if _has_polygons(obj):
            mask[fill_rings(obj["polygons"], width, height, obj.get("holes"))] = value
        elif obj.get("bbox"):
            x, y, w, h = obj["bbox"]
            x0, y0 = round(x * width), round(y * height)
            x1, y1 = max(x0, round((x + w) * width) - 1), max(y0, round((y + h) * height) - 1)
            mask[max(y0, 0) : y1 + 1, max(x0, 0) : x1 + 1] = value
    return Image.fromarray(mask)  # uint8 2-D: mode L


def resize_pair(image: Any, mask: Any, size: int, policy: str = fitting.LEGACY_RESIZE) -> tuple[Any, Any]:
    """Image (bilinear) and mask (nearest) turned into the ``size`` x ``size`` input by the resize policy.

    Letterbox bands are ``IGNORE`` in the mask: they are not part of the photo.

    Args:
        image: PIL image.
        mask: PIL class mask.
        size: Side of the square, in pixels.
        policy: The resize policy (one of ``fitting.RESIZE_POLICIES``).

    Returns:
        ``(image, mask)`` resized.
    """
    return (
        fitting.fit_image(image, size, policy),
        fitting.fit_image(mask, size, policy, Image.Resampling.NEAREST, IGNORE),
    )


def pixel_counts(items: list[dict[str, Any]], classes: list[str], size: int, policy: str) -> list[int]:
    """Pixels of each class (the background first) in the masks of a part, as the network sees them.

    The masks are drawn on a reduced copy (at most ``PIXEL_COUNT_SIDE`` pixels a side) and resized with
    the resize policy, as the network sees them; the letterbox bands are not counted (``IGNORE``).

    Args:
        items: The images of the part (``path`` and ``objects`` each).
        classes: The project's classes (without the background).
        size: Side of the square the network takes.
        policy: The resize policy (one of ``fitting.RESIZE_POLICIES``).

    Returns:
        One count per class, the background first.
    """
    side = min(size, PIXEL_COUNT_SIDE)
    counts = numpy.zeros(len(classes) + 1, dtype="int64")
    for item in items:
        with Image.open(item["path"]) as opened:
            width, height = opened.size  # the header only: the photo is not decoded
            if opened.getexif().get(EXIF_ORIENTATION, 1) in TRANSPOSED_ORIENTATIONS:
                width, height = height, width  # the labels sit on the photo as shown (EXIF rotation applied)
        scale = min(1.0, PIXEL_COUNT_SIDE / max(width, height))
        mask = rasterize_mask(
            item.get("objects") or [], max(1, round(width * scale)), max(1, round(height * scale)), classes
        )
        fitted = fitting.fit_image(mask, side, policy, Image.Resampling.NEAREST, IGNORE)
        counts += numpy.bincount(numpy.asarray(fitted).ravel(), minlength=IGNORE + 1)[: len(classes) + 1]
    return [int(c) for c in counts]


class SegmentationDataset:
    """Map-style dataset of image + class mask pairs (works with ``torch.utils.data.DataLoader``)."""

    def __init__(
        self,
        items: list[dict[str, Any]],
        classes: list[str],
        size: int,
        augmentations: list[dict[str, Any]] | None,
        resize: str = fitting.LEGACY_RESIZE,
    ) -> None:
        """Keep the items and the settings.

        Args:
            items: The images of one part (``path`` and ``objects`` each).
            classes: The project's classes (without the background).
            size: Side of the square the images are resized to.
            augmentations: Techniques applied to image and mask together; ``None`` only resizes
                (evaluation).
            resize: The resize policy (one of ``fitting.RESIZE_POLICIES``).
        """
        self.items = items
        self.classes = classes
        self.size = size
        self.resize = resize
        self.augmentations = augmentations  # None = evaluation (resize only)

    def __len__(self) -> int:
        """Number of images.

        Returns:
            The number of items in the part.
        """
        return len(self.items)

    def __getitem__(self, index: int) -> tuple[Any, Any]:
        """The normalized image and its class mask at ``index``.

        Args:
            index: Position in the part.

        Returns:
            ``(image tensor 3 x size x size, int64 mask tensor size x size)``; the pixels outside the photo
            are ``IGNORE`` in the mask.
        """
        item = self.items[index]
        with Image.open(item["path"]) as opened:
            # labels are drawn on the photo as shown (EXIF rotation applied)
            image = (ImageOps.exif_transpose(opened) or opened).convert("RGB")
        mask = rasterize_mask(item.get("objects") or [], image.width, image.height, self.classes)
        if self.augmentations:
            image, mask = augment.augment_pair(image, mask, self.augmentations, mask_fill=IGNORE)
        image, mask = resize_pair(image, mask, self.size, self.resize)
        mean, std = numpy.array(MEAN, dtype="float32"), numpy.array(STD, dtype="float32")
        array = (numpy.asarray(image, dtype="float32") / 255.0 - mean) / std
        return torch.from_numpy(array.transpose(2, 0, 1).copy()), torch.from_numpy(
            numpy.array(mask, dtype="int64")
        )


def make_loader(
    items: list[dict[str, Any]],
    augmentations: list[dict[str, Any]] | None,
    shuffle: bool,
    classes: list[str],
    size: int,
    resize: str,
    batch_size: int,
    workers: int,
    generator: Any,
    weights: list[float] | None = None,
) -> Any:
    """A data loader over ``items``.

    Args:
        items: the images of one part.
        augmentations: the techniques (``None`` reads without augmentation: evaluation).
        shuffle: shuffle with ``generator`` (the training part).
        classes: the project's classes (without the background).
        size: side of the square the images are resized to.
        resize: the resize policy (one of ``fitting.RESIZE_POLICIES``).
        batch_size: images per batch.
        workers: loader processes, kept for the whole training (0 loads in the main process).
        generator: the seeded random generator used when shuffling.
        weights: how often each image is drawn (``sampling_weights.sample_weights``); only for the shuffled
            training part, ``None`` shuffles every image once.

    Returns:
        A ``DataLoader``.
    """
    sampler = sampling_weights.weighted_sampler(weights, generator) if shuffle and weights else None
    return DataLoader(
        SegmentationDataset(items, classes, size, augmentations, resize),
        batch_size=batch_size,
        shuffle=shuffle and sampler is None,
        sampler=sampler,
        num_workers=workers,
        persistent_workers=workers > 0,  # new processes at every epoch cost seconds on Windows
        worker_init_fn=options.seed_worker,
        generator=generator if shuffle else None,
        drop_last=sampling_weights.drop_last_batch(len(items), batch_size, shuffle),
    )
