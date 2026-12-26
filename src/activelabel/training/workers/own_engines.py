"""The inference engines of the own models: Ultralytics YOLO, ONNX, plain box networks and Hugging Face."""

from __future__ import annotations

import json
from typing import Any

import numpy as np
import torch

try:
    from activelabel.training.workers import fitting
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
try:
    from activelabel.training.workers import tiles
except ImportError:  # run as a script in the training environment: the sibling file
    import tiles  # type: ignore[no-redef]
try:
    from activelabel.training.workers.own_decode import (
        MASK_THRESHOLD,
        as_numpy,
        best_candidates,
        corners_of,
        find_protos,
        first_tensor,
        oriented_corners,
        scored_points,
        semantic_of,
        softmax_scores,
        to_array,
        yolo_decode,
        yolo_masks,
        yolo_rows,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling file
    from own_decode import (  # type: ignore[no-redef]
        MASK_THRESHOLD,
        as_numpy,
        best_candidates,
        corners_of,
        find_protos,
        first_tensor,
        oriented_corners,
        scored_points,
        semantic_of,
        softmax_scores,
        to_array,
        yolo_decode,
        yolo_masks,
        yolo_rows,
    )

#: Output names of a torchvision-style detector exported to ONNX (``export_onnx.OUTPUTS``).
BOX_ROLES = ("boxes", "labels", "scores", "masks", "keypoints", "keypoints_scores")
#: The ONNX layouts ActiveLabel reads (:func:`onnx_layout`) and the kind of task each tells first (an
#: Ultralytics export: the task of its metadata).
ONNX_LAYOUTS = {
    "ultralytics": "",
    "yolo": "detection",
    "boxes": "detection",
    "logits": "classification",
    "map": "semantic",
}
ONNX_UNKNOWN = (
    "ActiveLabel reads these ONNX layouts: an Ultralytics export; the raw YOLO output (1, 4 + C (+ 32), "
    "anchors), with the mask prototypes (1, 32, h, w) for segmentation; boxes, labels and scores (and masks "
    "or keypoints) of a torchvision-style detector; one (N, C) output of a classifier or one (N, C, H, W) of "
    "semantic segmentation."
)


class YoloEngine:
    """A YOLO network (an Ultralytics checkpoint) or a YOLO ONNX export, through a ``forward`` function.

    Attributes:
        augment: run ``augmented`` instead of ``forward`` (Ultralytics' test-time augmentation; off by
            default).
        mask_threshold: probability from which a pixel is inside an instance's mask (segmentation).
    """

    def __init__(
        self,
        forward: Any,
        kind: str,
        count: int,
        size: int,
        points: int,
        threshold: float,
        augmented: Any = None,
        resize: str = "",
        stride: int = 0,
    ) -> None:
        """Keep how to run it.

        Args:
            forward: function of the ``(1, 3, size, size)`` input array that gives the raw output (every
                output: a segmentation model's mask prototypes follow its predictions).
            kind: ``classification``, ``detection``, ``keypoints``, ``instance`` or ``obb``.
            count: number of categories.
            size: input side (values 0..1, as Ultralytics prepares images).
            points: keypoints per object.
            threshold: lowest score kept.
            augmented: the same as ``forward`` with Ultralytics' test-time augmentation, or None when the
                network has none (see :func:`native_augment`).
            resize: the resize policy the network was trained with. ``stretch`` and ``center_crop`` (a model
                trained here on fitted photos) are kept; anything else is Ultralytics' own: letterbox for
                objects, center crop for classification.
            stride: largest stride of a PyTorch network, which then reads a letterboxed photo in Ultralytics'
                minimum rectangle (as its ``predict`` does); 0 for the whole square (a fixed-size ONNX input).
        """
        self.forward, self.kind, self.count = forward, kind, count
        own = "center_crop" if kind == "classification" else "letterbox"
        self.policy = resize if resize in ("stretch", "center_crop") else own
        self.size, self.points, self.threshold, self.stride = size, points, threshold, stride
        self.augmented, self.augment = augmented, False
        self.mask_threshold = MASK_THRESHOLD

    @property
    def native_tta(self) -> bool:
        """Whether this network has Ultralytics' own test-time augmentation.

        Returns:
            True when :attr:`augment` can be set.
        """
        return self.augmented is not None

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        width, height = image.size
        forward = self.augmented if self.augment and self.augmented is not None else self.forward
        shift = (0, 0)
        if self.policy == "letterbox":  # Ultralytics' own letterbox, the input it trained on
            array, shift = fitting.yolo_letterbox(image, self.size, self.stride)
        else:
            array = to_array(image, self.size, self.policy, (0, 0, 0), (1, 1, 1))
        raw = forward(array)
        out = first_tensor(raw)
        if self.kind == "classification":
            values = as_numpy(out)[0]
            return {"probabilities": softmax_scores(values).tolist(), "logits": values.tolist()}
        if self.kind == "instance":
            return self.segments(raw, out, (width, height), shift)
        if self.kind == "obb":
            return self.oriented(out, (width, height), shift)
        boxes, labels, scores, points = yolo_decode(out, self.count, self.points, self.threshold)
        box_array = np.asarray(boxes, dtype="float64").reshape(-1, 4) + [*shift, *shift]
        back = fitting.unfit_boxes(box_array, width, height, self.size, self.policy).tolist()
        if points is not None:
            shown = np.asarray(points, dtype="float64").reshape(-1, self.points, 3)
            shown[..., :2] += shift
            points = fitting.unfit_points(shown, width, height, self.size, self.policy).tolist()
        return {"boxes": back, "labels": labels, "scores": scores, "keypoints": points, "masks": None}

    def segments(
        self, raw: Any, out: Any, image_size: tuple[int, int], shift: tuple[int, int] = (0, 0)
    ) -> dict[str, Any]:
        """Objects of a YOLO segmentation model: its best candidates after an NMS, with their masks.

        Args:
            raw: the whole output (the prototypes are found in it, :func:`find_protos`).
            out: its predictions ``(1, 4 + C + k, anchors)`` or ``(1, n, 6 + k)``.
            image_size: ``(width, height)`` of the photo.
            shift: ``(x, y)`` from the input to the square letterbox (see :func:`fitting.yolo_letterbox`).

        Returns:
            See the module docstring (``masks``: :func:`yolo_masks`).
        """
        width, height = image_size
        protos = find_protos(raw, tuple(np.shape(out)), self.count)
        if shift != (0, 0):
            protos = self.square_protos(protos, shift)
        four, labels, scores, coefficients, centred = yolo_rows(
            out, self.count, int(protos.shape[1]), self.threshold
        )
        corners = corners_of(four) if centred else four
        best = best_candidates(corners, labels, scores)
        boxes = corners[best] + [*shift, *shift]
        masks = yolo_masks(
            coefficients[best], protos, boxes, image_size, (self.size, self.policy), self.mask_threshold
        )
        back = fitting.unfit_boxes(boxes.reshape(-1, 4), width, height, self.size, self.policy).tolist()
        return {
            "boxes": back,
            "labels": (labels[best] + 1).tolist(),
            "scores": scores[best].tolist(),
            "keypoints": None,
            "masks": masks,
        }

    def square_protos(self, protos: Any, shift: tuple[int, int]) -> Any:
        """Mask prototypes of a minimum-rectangle input widened to those of the square letterbox.

        The edges are repeated, which is what the bilinear scaling of the prototypes reads past them.

        Args:
            protos: the prototypes ``(1, k, h, w)`` of the input.
            shift: ``(x, y)`` from the input to the square letterbox (see :func:`fitting.yolo_letterbox`).

        Returns:
            The prototypes ``(1, k, h', w')`` of the ``size`` x ``size`` letterbox.
        """
        proto = torch.from_numpy(as_numpy(protos).astype("float32"))
        height, width = proto.shape[-2:]
        # the input is size - 2 * shift wide and high (the bands cut come in pairs of half a stride)
        pad_x = round(shift[0] * width / (self.size - 2 * shift[0]))
        pad_y = round(shift[1] * height / (self.size - 2 * shift[1]))
        return torch.nn.functional.pad(proto, (pad_x, pad_x, pad_y, pad_y), mode="replicate")

    def oriented(
        self, out: Any, image_size: tuple[int, int], shift: tuple[int, int] = (0, 0)
    ) -> dict[str, Any]:
        """Objects of a YOLO oriented-box (OBB) model: four corners each, and the box around them.

        The angle is the last column of the output (radians); the four box values are the center, the width
        and the height in both layouts (:func:`yolo_rows`).

        Args:
            out: the predictions ``(1, 4 + C + 1, anchors)`` or ``(1, n, 7)``.
            image_size: ``(width, height)`` of the photo.
            shift: ``(x, y)`` from the input to the square letterbox (see :func:`fitting.yolo_letterbox`).

        Returns:
            See the module docstring: ``polygons`` holds the corners in photo pixels.
        """
        width, height = image_size
        four, labels, scores, angles, _ = yolo_rows(out, self.count, 1, self.threshold)
        corners = oriented_corners(four, angles[:, 0]) + shift
        back = fitting.unfit_points(corners, width, height, self.size, self.policy)
        back[..., 0], back[..., 1] = back[..., 0].clip(0, width), back[..., 1].clip(0, height)
        boxes = np.concatenate([back.min(1), back.max(1)], 1) if len(back) else np.zeros((0, 4))
        return {
            "boxes": boxes.tolist(),
            "labels": (labels + 1).tolist(),
            "scores": scores.tolist(),
            "keypoints": None,
            "masks": None,
            "polygons": back.tolist(),
        }


class OnnxEngine:
    """A classifier or semantic segmentation network exported to ONNX with one output."""

    def __init__(self, session: Any, kind: str, settings: dict[str, Any]) -> None:
        """Keep the session and the input settings.

        Args:
            session: the onnxruntime session.
            kind: ``classification`` or ``semantic``.
            settings: ``size``, ``mean``, ``std`` and ``resize``.
        """
        self.session, self.kind, self.settings = session, kind, settings
        self.input = session.get_inputs()[0].name

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        s = self.settings
        array = to_array(image, int(s["size"]), str(s["resize"]), s["mean"], s["std"])
        out = self.session.run(None, {self.input: array})[0]
        if self.kind == "classification":
            values = np.asarray(out).reshape(-1)
            return {"probabilities": softmax_scores(values).tolist(), "logits": values.tolist()}
        width, height = image.size
        logits = torch.from_numpy(np.asarray(out, dtype="float32"))
        return semantic_of(logits, width, height, int(s["size"]), str(s["resize"]))


class BoxesEngine:
    """A torchvision-style detector exported to ONNX: ``boxes``, ``labels`` (from 1) and ``scores`` outputs.

    Instance models add ``masks`` ``(K, 1, H, W)`` probabilities, keypoint models ``keypoints``
    ``(K, P, 3)`` and their ``keypoints_scores`` ``(K, P)``; boxes and points are in pixels of the square
    input (see ``export_onnx.py``).

    Attributes:
        mask_threshold: probability from which a pixel is inside an instance's mask.
    """

    def __init__(
        self, session: Any, roles: dict[str, int], kind: str, settings: dict[str, Any], threshold: float
    ) -> None:
        """Keep the session, where each output is and the input settings.

        Args:
            session: the onnxruntime session.
            roles: position of each output (``boxes``, ``labels``, ``scores``, ``masks``, ``keypoints``,
                ``keypoints_scores``).
            kind: ``detection``, ``instance`` or ``keypoints``.
            settings: ``size``, ``mean``, ``std`` and ``resize``.
            threshold: lowest score kept.
        """
        self.session, self.roles, self.kind, self.settings = session, roles, kind, settings
        first = session.get_inputs()[0]
        self.input, self.batched = first.name, len(first.shape) == 4
        self.threshold, self.mask_threshold = threshold, MASK_THRESHOLD

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        s = self.settings
        width, height = image.size
        size, policy = int(s["size"]), str(s["resize"])
        array = to_array(image, size, policy, s["mean"], s["std"])
        outs = self.session.run(None, {self.input: array if self.batched else array[0]})
        scores = as_numpy(outs[self.roles["scores"]]).reshape(-1)
        keep = scores >= self.threshold
        boxes = as_numpy(outs[self.roles["boxes"]]).reshape(-1, 4)[keep]
        labels = np.asarray(outs[self.roles["labels"]]).reshape(-1)[keep].astype(int)
        found: dict[str, Any] = {
            "boxes": fitting.unfit_boxes(boxes, width, height, size, policy).tolist(),
            "labels": labels.tolist(),
            "scores": scores[keep].tolist(),
            "keypoints": None,
            "masks": None,
        }
        if self.kind == "keypoints" and "keypoints" in self.roles:
            points = as_numpy(outs[self.roles["keypoints"]])[keep]
            if "keypoints_scores" in self.roles:  # each point's confidence, as the PyTorch model gives it
                points = scored_points(points, as_numpy(outs[self.roles["keypoints_scores"]])[keep])
            found["keypoints"] = fitting.unfit_points(points, width, height, size, policy).tolist()
        if self.kind == "instance" and "masks" in self.roles:
            probabilities = torch.from_numpy(as_numpy(outs[self.roles["masks"]])[keep].astype("float32"))
            if probabilities.ndim == 4 and tuple(probabilities.shape[-2:]) != (size, size):
                probabilities = torch.nn.functional.interpolate(
                    probabilities, size=(size, size), mode="bilinear", align_corners=False
                )
            step = tiles.mask_step(width, height)
            grid = (-(-width // step), -(-height // step))
            back = fitting.unfit_map(
                probabilities.reshape(-1, 1, size, size), width, height, size, policy, grid
            )
            found["masks"] = list((back[:, 0] > self.mask_threshold).numpy())
        return found


def box_roles(outputs: list[Any]) -> dict[str, int] | None:
    """Where the outputs of a torchvision-style detector are, by their names or else by their shapes.

    By shape: ``(K, 4)`` boxes, an integer ``(K,)`` for the labels, a float ``(K,)`` for the scores, a 4-D
    output for masks and a 3-D one for keypoints; every output must be one of these.

    Args:
        outputs: the session's outputs (``name``, ``shape`` and ``type`` of each).

    Returns:
        The position of each output found (``boxes``, ``labels`` and ``scores`` at least), or None when the
        outputs are not those of such a detector.
    """
    names = [str(o.name) for o in outputs]
    if {"boxes", "labels", "scores"} <= set(names):
        return {role: names.index(role) for role in BOX_ROLES if role in names}
    roles: dict[str, int] = {}
    for i, output in enumerate(outputs):
        shape, kind = list(output.shape), str(output.type)
        role = (
            "boxes"
            if len(shape) == 2 and shape[-1] == 4
            else "labels"
            if len(shape) == 1 and "int" in kind
            else "scores"
            if len(shape) == 1 and "float" in kind
            else "masks"
            if len(shape) == 4
            else "keypoints"
            if len(shape) == 3
            else ""
        )
        if not role or role in roles:
            return None
        roles[role] = i
    return roles if {"boxes", "labels", "scores"} <= set(roles) else None


def onnx_layout(outputs: list[Any], meta: dict[str, str]) -> str:
    """Which of the layouts ActiveLabel reads an ONNX file has (``ONNX_LAYOUTS``), by its outputs.

    Args:
        outputs: the session's outputs (``name``, ``shape`` and ``type`` of each).
        meta: the file's metadata (an Ultralytics export names its categories in ``names``).

    Returns:
        ``ultralytics``, ``boxes`` (torchvision-style detector), ``logits`` (one ``(N, C)`` output), ``map``
        (one ``(N, C, H, W)`` output) or ``yolo`` (a raw YOLO output ``(1, rows, anchors)``, with the mask
        prototypes ``(1, k, h, w)`` as a second output for segmentation).

    Raises:
        ValueError: another layout (the message lists those that are read).
    """
    if "names" in meta:
        return "ultralytics"
    if box_roles(outputs) is not None:
        return "boxes"
    ranks = [len(o.shape) for o in outputs]
    if ranks == [2]:
        return "logits"
    if ranks == [4]:
        return "map"
    if ranks in ([3], [3, 4]):
        return "yolo"
    raise ValueError(f"{ONNX_UNKNOWN} This file gives {[list(o.shape) for o in outputs]}.")


def metadata_input(meta: dict[str, str]) -> dict[str, Any]:
    """The input settings an ActiveLabel ONNX export records in its metadata (``export_onnx.onnx_metadata``).

    Args:
        meta: the file's metadata (text values).

    Returns:
        ``size``, ``resize``, ``mean`` and ``std`` when the metadata gives them (``mean`` and ``std`` are
        empty there when the network normalizes the image itself: left out).
    """
    out: dict[str, Any] = {}
    if meta.get("resize") in fitting.RESIZE_POLICIES:
        out["resize"] = meta["resize"]
    if str(meta.get("image_size") or "").isdigit():
        out["size"] = int(meta["image_size"])
    for key in ("mean", "std"):
        try:
            values = json.loads(meta.get(key) or "[]")
        except ValueError:
            values = []
        if isinstance(values, list) and len(values) == 3:
            out[key] = [float(v) for v in values]
    return out


def yolo_layout(outputs: list[Any], points: int) -> tuple[str, int | None]:
    """The kind of task and the number of categories of a raw YOLO output, by its shapes.

    Args:
        outputs: the session's outputs: the predictions, and the mask prototypes of a segmentation model.
        points: keypoints per object the person set (0: none).

    Returns:
        ``(kind, categories)``: ``instance`` with prototypes, else ``detection``; the categories are known
        only for the column layout ``(1, 4 + C (+ k), anchors)`` with fixed sizes (else None).
    """
    shape = list(outputs[0].shape)
    masks = int(outputs[1].shape[1]) if len(outputs) > 1 and isinstance(outputs[1].shape[1], int) else 0
    rows, anchors = (shape[-2], shape[-1]) if len(shape) == 3 else (None, None)
    count = None
    if isinstance(rows, int) and isinstance(anchors, int) and rows < anchors:
        count = rows - 4 - masks - points * 3
    return ("instance" if len(outputs) > 1 else "detection"), (count if count and count > 0 else None)


class HfEngine:
    """A Hugging Face ``transformers`` model (classification, detection or semantic segmentation)."""

    def __init__(
        self,
        model: Any,
        processor: Any,
        kind: str,
        settings: dict[str, Any],
        ids: list[int],
        threshold: float,
    ) -> None:
        """Keep the model and how to prepare images.

        Args:
            model: the transformers model, in eval mode.
            processor: its image processor (needed by a detector), or ``None``.
            kind: ``classification``, ``detection`` or ``semantic``.
            settings: ``size``, ``mean``, ``std`` and ``resize`` (classification and semantic segmentation).
            ids: the label ids of the model, in category order.
            threshold: lowest score kept (detection).
        """
        self.model, self.processor, self.kind, self.settings = model, processor, kind, settings
        self.position = {label: i for i, label in enumerate(ids)}
        self.threshold = threshold

    @torch.no_grad()
    def run(self, image: Any) -> dict[str, Any]:
        """Predict on one photo.

        Args:
            image: RGB PIL image.

        Returns:
            See the module docstring.
        """
        device = next(self.model.parameters()).device
        width, height = image.size
        if self.kind == "detection":
            inputs = self.processor(images=image, return_tensors="pt").to(device)
            outputs = self.model(**inputs)
            found = self.processor.post_process_object_detection(
                outputs, threshold=self.threshold, target_sizes=[(height, width)]
            )[0]
            labels = [self.position.get(int(i), -1) + 1 for i in found["labels"].tolist()]
            kept = [i for i, label in enumerate(labels) if label > 0]
            return {
                "boxes": [found["boxes"].tolist()[i] for i in kept],
                "labels": [labels[i] for i in kept],
                "scores": [found["scores"].tolist()[i] for i in kept],
                "keypoints": None,
                "masks": None,
            }
        s = self.settings
        array = to_array(image, int(s["size"]), str(s["resize"]), s["mean"], s["std"])
        logits = self.model(pixel_values=torch.from_numpy(array).to(device)).logits
        if self.kind == "classification":
            values = logits[0].cpu().numpy()
            return {"probabilities": softmax_scores(values).tolist(), "logits": values.tolist()}
        return semantic_of(logits, width, height, int(s["size"]), str(s["resize"]))


def input_of(own: dict[str, Any], found_size: int | None, fallback: int) -> dict[str, Any]:
    """The input settings to use: the person's, else what the file says, else the fallback side.

    Args:
        own: the ``own`` part of the spec.
        found_size: the input side the file gives, if any.
        fallback: the side when neither gives one.

    Returns:
        ``size``, ``mean``, ``std`` and ``resize``.
    """
    given = dict(own.get("input") or {})
    return {
        "size": int(given.get("size") or found_size or fallback),
        "mean": given.get("mean") or [0.485, 0.456, 0.406],
        "std": given.get("std") or [0.229, 0.224, 0.225],
        "resize": given.get("resize") or "stretch",
    }


def missing_settings(own: dict[str, Any], kind: str, categories: list[str]) -> list[str]:
    """Settings still missing to run the model.

    Args:
        own: the ``own`` part of the spec.
        kind: the kind of task known now.
        categories: the categories known now.

    Returns:
        ``task_kind`` and/or ``categories`` (and ``model`` for a checkpoint without an architecture).
    """
    out = [] if kind else ["task_kind"]
    if own.get("format") == "checkpoint" and not own.get("worker"):
        out.append("model")
    return out if categories else [*out, "categories"]
