"""Decoding an own model: its input array, YOLO rows and masks, keypoint confidences and semantic maps."""

from __future__ import annotations

from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers import fitting
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
try:
    from activelabel.training.workers import run_failures
except ImportError:  # run as a script in the training environment: the sibling file
    import run_failures  # type: ignore[no-redef]
try:
    from activelabel.training.workers import tiles
except ImportError:  # run as a script in the training environment: the sibling file
    import tiles  # type: ignore[no-redef]
MASK_SIDE = 512  # longer side of a semantic map sent back (predict.MAX_MASK_SIDE)
MASK_THRESHOLD = 0.5  # instance mask probability that counts as inside the object (predict.MASK_THRESHOLD)
MAX_MASKED = 300  # a YOLO segmentation model keeps its best candidates (Ultralytics' max_det) for the masks
CANDIDATE_IOU = 0.7  # Ultralytics' default NMS IoU: the raw candidates are merged with it before that cut
MASK_CHUNK = 16  # masks brought back to the photo at once (bounds the memory of a run)


def best_candidates(boxes: Any, labels: Any, scores: Any, most: int = MAX_MASKED) -> Any:
    """The best candidates of a raw YOLO output after a per-class NMS, as Ultralytics keeps them.

    The NMS comes first, so the duplicates of strong objects do not take the places of weaker objects; the
    prediction's own NMS (with its IoU) runs again afterwards.

    Args:
        boxes: ``(n, 4)`` corners ``x1, y1, x2, y2``.
        labels: ``(n,)`` categories.
        scores: ``(n,)`` scores.
        most: the most kept.

    Returns:
        Indices of the kept candidates, best score first.
    """
    boxes = np.asarray(boxes, dtype="float64").reshape(-1, 4)
    labels = np.asarray(labels).reshape(-1)
    areas = np.prod(np.clip(boxes[:, 2:] - boxes[:, :2], 0, None), axis=1)
    order = np.argsort(-np.asarray(scores), kind="stable")
    kept: list[int] = []
    while order.size and len(kept) < most:
        top, rest = order[0], order[1:]
        kept.append(int(top))
        sides = np.minimum(boxes[top, 2:], boxes[rest, 2:]) - np.maximum(boxes[top, :2], boxes[rest, :2])
        inter = np.prod(np.clip(sides, 0, None), axis=1)
        iou = inter / np.maximum(areas[top] + areas[rest] - inter, 1e-9)
        order = rest[(iou <= CANDIDATE_IOU) | (labels[rest] != labels[top])]
    return np.asarray(kept, dtype=int)


def first_tensor(value: Any) -> Any:
    """The first tensor or array of a network's output (a tensor, or a tuple, list or dict holding one).

    Args:
        value: the output.

    Returns:
        The tensor (or array).

    Raises:
        ValueError: the output holds no tensor.
    """
    found = _tensors(value)
    if not found:
        raise run_failures.CodedValueError("The model gave no output.", "own_output_empty")
    return found[0]


def as_numpy(value: Any) -> Any:
    """A tensor or array as a float64 numpy array.

    Args:
        value: a torch tensor, a numpy array or nested lists.

    Returns:
        The numpy array.
    """
    return np.asarray(
        value.detach().cpu().numpy() if isinstance(value, torch.Tensor) else value, dtype="float64"
    )


def _tensors(value: Any) -> list[Any]:
    """Every tensor or array of a network's output, in order (nested tuples, lists and dicts opened).

    Args:
        value: the output.

    Returns:
        The tensors and arrays.
    """
    if isinstance(value, torch.Tensor | np.ndarray):
        return [value]
    items = (
        list(value.values()) if isinstance(value, dict) else value if isinstance(value, list | tuple) else []
    )
    return [found for item in items for found in _tensors(item)]


def yolo_rows(pred: Any, count: int, extra: int, threshold: float) -> tuple[Any, Any, Any, Any, bool]:
    """Candidates of a YOLO output above ``threshold`` (before NMS), in input pixels.

    Two layouts are read: one column per anchor ``(1, 4 + count + extra, anchors)`` with the box as center,
    width and height and one score per category (YOLOv8, YOLO11), and one row per detection
    ``(1, n, 6 + extra)`` with four box values, the score and the category (end-to-end heads such as YOLO26:
    ``x1, y1, x2, y2``, or center, width and height for oriented boxes). ``extra`` columns follow: keypoints
    (3 per point), mask coefficients or the angle of an oriented box.

    Args:
        pred: the output (tensor or array).
        count: number of categories.
        extra: columns after the box, the score(s) and the category.
        threshold: lowest score kept.

    Returns:
        ``(four box values (n, 4), categories from 0 (n,), scores (n,), extra columns (n, extra), centred)``:
        ``centred`` is True for the column layout (center, width, height).

    Raises:
        ValueError: the output has neither layout.
    """
    array = as_numpy(pred)
    array = array[0] if array.ndim == 3 else array
    if array.ndim == 2 and array.shape[0] == 4 + count + extra:
        rows = array.T
        scores_all = rows[:, 4 : 4 + count]
        labels, scores = scores_all.argmax(1), scores_all.max(1)
        four, rest, centred = rows[:, :4], rows[:, 4 + count :], True
    elif array.ndim == 2 and array.shape[1] == 6 + extra:
        four, scores, labels, rest = array[:, :4], array[:, 4], array[:, 5].astype(int), array[:, 6:]
        centred = False
    else:
        raise run_failures.CodedValueError(
            f"The output {list(np.shape(pred))} is not that of a YOLO model with {count} categories.",
            "own_output_not_yolo",
            shape=str(list(np.shape(pred))),
            categories=count,
        )
    keep = (scores >= threshold) & (labels >= 0) & (labels < count)
    return four[keep], labels[keep], scores[keep], rest[keep], centred


def scored_points(points: Any, logits: Any) -> Any:
    """Keypoints whose third value is their confidence: the sigmoid of torchvision's ``keypoints_scores``.

    Keypoint R-CNN writes 1 as the third value of every point and gives each point's confidence apart, as the
    logit of its heatmap peak; the sigmoid puts it on the 0 to 1 scale of a YOLO pose model's points.

    Args:
        points: ``(K, P, 3)`` keypoints (``x``, ``y``, visibility).
        logits: ``(K, P)`` keypoint scores.

    Returns:
        A float copy of ``points`` with the confidence of each point as its third value.
    """
    out = np.array(points, dtype=np.float64, copy=True)
    out[..., 2] = 1.0 / (1.0 + np.exp(-np.asarray(logits, dtype=np.float64)))
    return out


def corners_of(four: Any) -> Any:
    """Boxes ``[x1, y1, x2, y2]`` of boxes given as center, width and height.

    Args:
        four: array ``(n, 4)`` of ``cx, cy, w, h``.

    Returns:
        The array ``(n, 4)`` of corners.
    """
    cx, cy, w, h = four[:, 0], four[:, 1], four[:, 2], four[:, 3]
    return np.stack([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], 1).reshape(-1, 4)


def yolo_decode(
    pred: Any, count: int, points: int, threshold: float
) -> tuple[list[list[float]], list[int], list[float], list[list[list[float]]] | None]:
    """Detections of a YOLO output, in input pixels, above ``threshold`` (before NMS; see :func:`yolo_rows`).

    Args:
        pred: the output (tensor or array).
        count: number of categories.
        points: keypoints per object (0 without).
        threshold: lowest score kept.

    Returns:
        ``(boxes [x1, y1, x2, y2], labels from 1, scores, keypoints [x, y, visibility] or None)``.

    Raises:
        ValueError: the output is not that of a YOLO model with ``count`` categories.
    """
    four, labels, scores, rest, centred = yolo_rows(pred, count, points * 3, threshold)
    boxes = corners_of(four) if centred else four
    keypoints = rest.reshape(-1, points, 3).tolist() if points else None
    return boxes.tolist(), (labels + 1).tolist(), scores.tolist(), keypoints


def oriented_corners(four: Any, angles: Any) -> Any:
    """The four corners of oriented boxes (center, width, height and angle, as Ultralytics' OBB models give).

    Args:
        four: array ``(n, 4)`` of ``cx, cy, w, h``.
        angles: array ``(n,)`` of angles in radians.

    Returns:
        Array ``(n, 4, 2)`` of the corners, in order around the box.
    """
    cos, sin = np.cos(angles)[:, None], np.sin(angles)[:, None]
    half_w, half_h = four[:, 2:3] / 2, four[:, 3:4] / 2
    dx = np.array([-1.0, 1.0, 1.0, -1.0])[None] * half_w
    dy = np.array([-1.0, -1.0, 1.0, 1.0])[None] * half_h
    xs = four[:, 0:1] + dx * cos - dy * sin
    ys = four[:, 1:2] + dx * sin + dy * cos
    return np.stack([xs, ys], -1).reshape(-1, 4, 2)


def find_protos(raw: Any, pred_shape: tuple[int, ...], count: int) -> Any:
    """The mask prototypes ``(1, k, h, w)`` of a YOLO segmentation output, ``k`` matching the predictions.

    Args:
        raw: the whole output of the network (the predictions first, the prototypes in it).
        pred_shape: shape of the predictions.
        count: number of categories.

    Returns:
        The prototypes (tensor or array).

    Raises:
        ValueError: no 4-D output has as many channels as the predictions have mask coefficients.
    """
    dims = pred_shape[1:] if len(pred_shape) == 3 else pred_shape
    for tensor in _tensors(raw)[1:]:
        k = int(tensor.shape[1]) if len(tensor.shape) == 4 else 0
        if k and (4 + count + k == dims[0] or 6 + k == dims[-1]):
            return tensor
    raise run_failures.CodedValueError(
        "A YOLO segmentation model gives mask prototypes (1, 32, h, w) next to its detections "
        f"(1, 4 + {count} + 32, anchors): this output has none.",
        "own_output_no_prototypes",
        categories=count,
    )


def yolo_masks(
    coefficients: Any,
    protos: Any,
    boxes: Any,
    image_size: tuple[int, int],
    fit: tuple[int, str],
    cut: float = MASK_THRESHOLD,
) -> list[Any]:
    """Boolean masks over the photo of YOLO mask coefficients (as Ultralytics: sigmoid, cut to the box).

    Args:
        coefficients: array ``(n, k)`` of the mask coefficients of each detection.
        protos: the prototypes ``(1, k, h, w)`` (or ``(k, h, w)``) of the input.
        boxes: array ``(n, 4)`` of the boxes ``[x1, y1, x2, y2]`` in input pixels.
        image_size: ``(width, height)`` of the photo.
        fit: side of the square input and the resize policy that brought the photo to it.
        cut: probability from which a pixel is inside the object.

    Returns:
        One 2-D boolean array per detection, the photo reduced to at most ``MASK_SIDE`` pixels on its
        longer side (``tiles.mask_step``).
    """
    width, height = image_size
    size, policy = fit
    proto = torch.from_numpy(as_numpy(protos).astype("float32"))
    k, ph, pw = proto.shape[-3:]
    flat = torch.from_numpy(np.asarray(coefficients, dtype="float32").reshape(-1, k)) @ proto.reshape(k, -1)
    logits = flat.reshape(-1, 1, ph, pw)
    step = tiles.mask_step(width, height)
    grid = (-(-width // step), -(-height // step))
    span = torch.arange(size, dtype=torch.float32) + 0.5
    edges = torch.from_numpy(np.asarray(boxes, dtype="float32").reshape(-1, 4))
    out: list[Any] = []
    for start in range(0, len(logits), MASK_CHUNK):
        part = torch.nn.functional.interpolate(
            logits[start : start + MASK_CHUNK], size=(size, size), mode="bilinear", align_corners=False
        ).sigmoid()
        box = edges[start : start + MASK_CHUNK]
        inside_x = (span[None] >= box[:, 0:1]) & (span[None] <= box[:, 2:3])
        inside_y = (span[None] >= box[:, 1:2]) & (span[None] <= box[:, 3:4])
        part = part * (inside_y[:, :, None] & inside_x[:, None, :])[:, None]
        back = fitting.unfit_map(part, width, height, size, policy, grid)
        out += list((back[:, 0] > cut).numpy())
    return out


def softmax_scores(values: Any) -> Any:
    """Probabilities of a vector of scores (kept when it already is one).

    Args:
        values: 1-D array of logits or probabilities.

    Returns:
        The probabilities.
    """
    values = np.asarray(values, dtype="float64")
    if values.min() >= 0 and abs(values.sum() - 1.0) < 1e-3:
        return values
    shifted = np.exp(values - values.max())
    return shifted / shifted.sum()


def semantic_maps(logits: Any, shown: Any = None) -> dict[str, Any]:
    """Class map and confidence of per-pixel logits ``(1, C, h, w)`` already on the photo.

    Args:
        logits: the logits tensor.
        shown: boolean ``(h, w)`` array of the pixels the input showed, for an own model (its map then
            counts categories from 1, 0 for a pixel not shown); None for a model trained here, whose channel
            0 is the background (the map is the channel).

    Returns:
        ``classes_map`` and ``confidence`` as 2-D numpy arrays.
    """
    confidence, classes_map = torch.softmax(logits.float(), dim=1)[0].max(0)
    classes = classes_map.cpu().numpy()
    if shown is not None:
        classes = (classes + 1) * np.asarray(shown)
    return {"classes_map": classes, "confidence": confidence.cpu().numpy()}


def semantic_of(logits: Any, width: int, height: int, size: int, policy: str) -> dict[str, Any]:
    """Class map and confidence of per-category logits ``(1, C, h, w)`` of the input, over the photo.

    Args:
        logits: tensor of the network's output (any resolution: brought to the input side first).
        width: photo width in pixels.
        height: photo height in pixels.
        size: side of the square input.
        policy: the resize policy of the input.

    Returns:
        ``classes_map`` (category position plus one; 0 where the input did not show the photo) and
        ``confidence``, at most ``MASK_SIDE`` pixels on the longer side, with the ``logits`` on the photo and
        the ``shown`` pixels they come from (see :func:`semantic_maps`).
    """
    if tuple(logits.shape[-2:]) != (size, size):
        logits = torch.nn.functional.interpolate(
            logits, size=(size, size), mode="bilinear", align_corners=False
        )
    step = max(1, -(-max(width, height) // MASK_SIDE))
    grid = (-(-width // step), -(-height // step))
    back = fitting.unfit_map(logits.float(), width, height, size, policy, grid)
    shown = (
        fitting.unfit_map(torch.ones_like(logits[:, :1]).float(), width, height, size, policy, grid)[0, 0]
        > 0.5
    )
    shown_pixels = shown.cpu().numpy()
    return {"logits": back, "shown": shown_pixels, **semantic_maps(back, shown_pixels)}


def to_array(image: Any, size: int, policy: str, mean: Any, std: Any) -> Any:
    """The ``(1, 3, size, size)`` float32 input of a photo, normalized.

    Args:
        image: RGB PIL image.
        size: side of the square input.
        policy: resize policy.
        mean: per-channel mean (of values 0..1).
        std: per-channel standard deviation.

    Returns:
        The numpy array.
    """
    fitted = np.asarray(fitting.fit_image(image, size, policy), dtype="float32") / 255.0
    normalised = (fitted - np.asarray(mean, dtype="float32")) / np.asarray(std, dtype="float32")
    return np.ascontiguousarray(normalised.transpose(2, 0, 1)[None])


def native_augment(network: Any) -> bool:
    """Whether an Ultralytics network runs Ultralytics' own test-time augmentation (``augment=True``).

    Ultralytics flips and rescales the input of a detection network and merges the boxes before the NMS; other
    networks (classification, pose) and end-to-end heads (such as YOLO26) fall back to one plain run there,
    so ActiveLabel flips them itself.

    Args:
        network: the Ultralytics network object.

    Returns:
        True for a detection network without an end-to-end head.
    """
    layers = getattr(network, "model", None)
    head = layers[-1] if isinstance(layers, torch.nn.Sequential) and len(layers) else None
    end_to_end = bool(getattr(network, "end2end", False) or getattr(head, "end2end", False))
    return type(network).__name__ == "DetectionModel" and not end_to_end
