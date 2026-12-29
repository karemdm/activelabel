"""The images and targets of the detection worker: boxes, masks and keypoints, the dataset and its loader."""

from __future__ import annotations

from typing import Any

import numpy as np
import torch
from PIL import Image, ImageOps
from torch.utils.data import DataLoader
from torchvision.transforms.functional import pil_to_tensor

try:
    from activelabel.training.workers import augment, options
    from activelabel.training.workers.common import fill_rings
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import augment  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    from common import fill_rings  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting, sampling_weights
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import sampling_weights  # type: ignore[no-redef]

Array = Any


def polygon_mask(
    polygons: list[list[list[float]]] | None,
    width: int,
    height: int,
    holes: list[list[list[float]]] | None = None,
) -> Array:
    """``(height, width)`` uint8 mask, 1 inside the rings and outside the holes (relative points).

    Args:
        polygons: Rings of relative ``[x, y]`` points (``None`` or empty gives an empty mask).
        width: Mask width in pixels.
        height: Mask height in pixels.
        holes: Rings of relative ``[x, y]`` points cut out of the polygons (``None``: no hole).

    Returns:
        The mask array, the pixels pycocotools would fill (see ``common.fill_rings``).
    """
    return fill_rings(polygons, width, height, holes).astype(np.uint8)


def keypoints_array(keypoints: list[list[float]] | None, count: int, width: int, height: int) -> Array:
    """``(count, 3)`` array of absolute ``[x, y, visibility]``; missing points are ``[0, 0, 0]``.

    Args:
        keypoints: Relative ``[x, y]`` or ``[x, y, visibility]`` points (visibility defaults to 2).
        count: Number of points per object.
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        The float32 array.
    """
    out = np.zeros((count, 3), dtype=np.float32)
    for i, point in enumerate((keypoints or [])[:count]):
        visibility = point[2] if len(point) > 2 else 2
        if visibility > 0:
            out[i] = (point[0] * width, point[1] * height, visibility)
    return out


def object_box(obj: dict[str, Any], width: int, height: int) -> list[float] | None:
    """Absolute ``[x1, y1, x2, y2]`` of an object (its box, else the extent of polygons or points).

    Args:
        obj: Spec object with a relative ``bbox``, ``polygons`` or ``keypoints``.
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        The box clipped to the image, or None when it has no area (less than one pixel on a side).
    """
    box: list[float] | None = None
    if obj.get("bbox"):
        x, y, w, h = obj["bbox"]
        box = [x * width, y * height, (x + w) * width, (y + h) * height]
    elif obj.get("polygons"):
        points = [p for ring in obj["polygons"] for p in ring]
        if points:
            xs, ys = [p[0] * width for p in points], [p[1] * height for p in points]
            box = [min(xs), min(ys), max(xs), max(ys)]
    elif obj.get("keypoints"):
        points = [p for p in obj["keypoints"] if (p[2] if len(p) > 2 else 2) > 0]
        if points:
            xs, ys = [p[0] * width for p in points], [p[1] * height for p in points]
            box = [min(xs), min(ys), max(xs), max(ys)]
    if box is None:
        return None
    box = [min(max(box[0], 0.0), width), min(max(box[1], 0.0), height)] + [
        min(max(box[2], 0.0), width),
        min(max(box[3], 0.0), height),
    ]
    if box[2] - box[0] < 1.0 or box[3] - box[1] < 1.0:
        return None
    return box


def build_target(
    item: dict[str, Any], width: int, height: int, task: str, num_keypoints: int
) -> dict[str, Array]:
    """Numpy target of an image.

    ``boxes`` (N, 4) xyxy in pixels, ``labels`` (N,) = class + 1 and, by task,
    ``masks`` (N, H, W) uint8 or ``keypoints`` (N, K, 3).

    Args:
        item: Spec item with its ``objects``.
        width: Image width in pixels.
        height: Image height in pixels.
        task: ``detection``, ``instance`` or ``keypoints``.
        num_keypoints: Points per object (used by the ``keypoints`` task).

    Returns:
        The target dict of numpy arrays; objects without a usable box are left out.
    """
    boxes: list[list[float]] = []
    labels: list[int] = []
    masks: list[Array] = []
    points: list[Array] = []
    for obj in item.get("objects", []):
        box = object_box(obj, width, height)
        if box is None:
            continue
        boxes.append(box)
        labels.append(int(obj["label"]) + 1)
        if task == "instance":
            if obj.get("polygons"):
                mask = polygon_mask(obj["polygons"], width, height, obj.get("holes"))
            else:
                mask = np.zeros((height, width), dtype=np.uint8)
                mask[int(box[1]) : int(np.ceil(box[3])), int(box[0]) : int(np.ceil(box[2]))] = 1
            masks.append(mask)
        if task == "keypoints":
            points.append(keypoints_array(obj.get("keypoints"), num_keypoints, width, height))
    target: dict[str, Array] = {
        "boxes": np.array(boxes, dtype=np.float32).reshape(-1, 4),
        "labels": np.array(labels, dtype=np.int64),
    }
    if task == "instance":
        target["masks"] = np.stack(masks) if masks else np.zeros((0, height, width), dtype=np.uint8)
    if task == "keypoints":
        target["keypoints"] = (
            np.stack(points) if points else np.zeros((0, num_keypoints, 3), dtype=np.float32)
        )
    return target


class DetectionDataset:
    """Map-style dataset of spec items: ``(image tensor 0..1, target dict of tensors)``."""

    def __init__(
        self,
        items: list[dict[str, Any]],
        task: str,
        num_keypoints: int,
        augmentations: list[dict[str, Any]] | None = None,
        size: int = 0,
        resize: str = "",
    ) -> None:
        """Keep the items, the augmentation techniques and the resize policy.

        Args:
            items: The images of one part (``path`` and ``objects`` each).
            task: ``detection``, ``instance`` or ``keypoints``.
            num_keypoints: Points per object (0 when the task has none).
            augmentations: The techniques applied to each image (training); ``None`` or empty reads as is.
            size: Side of the square input; 0 keeps the photo's size (the network resizes it).
            resize: The resize policy (one of ``fitting.RESIZE_POLICIES``), used when ``size`` is given.
        """
        self.items, self.task, self.num_keypoints = items, task, num_keypoints
        self.augmentations = augmentations or []
        self.size, self.resize = size, resize

    def __len__(self) -> int:
        """Number of images.

        Returns:
            The number of items in the part.
        """
        return len(self.items)

    def __getitem__(self, index: int) -> tuple[Any, dict[str, Any]]:
        """The image tensor and the target tensors at ``index``.

        Args:
            index: Position in the part.

        Returns:
            ``(image tensor 0..1, target dict of tensors)``, after the augmentation and the resize policy
            (boxes, masks and keypoints move with the image).
        """
        with Image.open(self.items[index]["path"]) as opened:
            # labels are drawn on the photo as shown (EXIF rotation applied)
            image = (ImageOps.exif_transpose(opened) or opened).convert("RGB")
        width, height = image.size
        target = build_target(self.items[index], width, height, self.task, self.num_keypoints)
        if self.augmentations:
            image, target = augment.augment_objects(image, target, self.augmentations)
        visible = image.size
        if self.size:
            target = fitting.fit_target(target, width, height, self.size, self.resize)
            image = fitting.fit_image(image, self.size, self.resize)
            visible = visible_size(fitting.fit_layout(width, height, self.size, self.resize), self.size)
        target["content_size"] = np.array(visible, dtype=np.int64)  # the photo without letterbox bands (#886)
        tensor = pil_to_tensor(image).float() / 255.0
        return tensor, {k: torch.from_numpy(np.ascontiguousarray(v)) for k, v in target.items()}


def visible_size(layout: tuple[int, int, int, int], size: int) -> tuple[int, int]:
    """The part of the square input the photo covers (letterbox leaves bands; center_crop cuts the photo).

    Args:
        layout: ``(scaled width, scaled height, left, top)`` of ``fitting.fit_layout``.
        size: side of the square input.

    Returns:
        ``(width, height)`` in pixels of the photo inside the input.
    """
    width, height, left, top = layout
    return min(left + width, size) - max(left, 0), min(top + height, size) - max(top, 0)


def collate(batch: list[Any]) -> tuple[Any, ...]:
    """Detection batches are lists (images differ in size).

    Args:
        batch: The ``(image, target)`` pairs of a batch.

    Returns:
        ``(images, targets)`` as tuples.
    """
    return tuple(zip(*batch, strict=True))


def make_loader(
    items: list[dict[str, Any]],
    train_mode: bool,
    task: str,
    keypoints: int,
    augmentations: list[dict[str, Any]],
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
        train_mode: shuffle and augment (the training part) instead of only reading.
        task: ``detection``, ``instance`` or ``keypoints``.
        keypoints: points per object (0 when the task has none).
        augmentations: the techniques applied in train mode.
        size: side of the square input.
        resize: the resize policy (one of ``fitting.RESIZE_POLICIES``).
        batch_size: images per batch.
        workers: loader processes, kept for the whole training (0 loads in the main process).
        generator: the seeded random generator used when shuffling.
        weights: how often each image is drawn (``sampling_weights.sample_weights``); only for the shuffled
            training part, ``None`` shuffles every image once.

    Returns:
        A ``DataLoader`` yielding ``(images, targets)`` batches.
    """
    sampler = sampling_weights.weighted_sampler(weights, generator) if train_mode and weights else None
    return DataLoader(
        DetectionDataset(items, task, keypoints, augmentations if train_mode else None, size, resize),
        batch_size=batch_size,
        shuffle=train_mode and sampler is None,
        sampler=sampler,
        num_workers=workers,
        persistent_workers=workers > 0,  # new processes at every epoch cost seconds on Windows
        worker_init_fn=options.seed_worker,
        collate_fn=collate,
        generator=generator if train_mode else None,
        drop_last=sampling_weights.drop_last_batch(len(items), batch_size, train_mode),
    )
