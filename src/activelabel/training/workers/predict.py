"""Labels from a saved model for new images (run by ActiveLabel in the training environment).

Usage: ``python predict.py spec.json``. The spec has ``checkpoint`` (``best.pt``), ``worker`` (the
training worker module that builds the network: ``classification`` or ``detection``; a regression network is
built by ``classification``), ``task`` (``classification``, ``detection``, ``keypoints``, ``instance``,
``obb`` (oriented boxes, own models only), ``semantic`` or ``regression``), ``build`` (what that worker's
``build_model`` reads), ``classes`` (in the order of the network's outputs), ``threshold`` (lowest confidence
kept),
``model`` (the saved model's name, e.g. ``m1``), ``items`` (``[{"id", "path"}]``) and ``device`` (``auto``,
``cpu``, ``cuda:N`` or ``mps``; ``auto`` when absent). Optional: ``options`` (the inference parameters of the
run, see ``activelabel/preannotate/options.py``: ``nms_iou``, ``max_detections``, ``class_agnostic_nms``,
``min_size``, ``mask_threshold``, ``point_threshold``, ``margin``, ``tta``, ``tile_size``, ``tile_overlap``,
``tile_full_image``; the defaults when absent), ``keep`` (the project
classes to write; the others are treated like categories the project does not use), ``logits`` (true: a
classification ``prediction`` event also carries the raw ``logits``, for the label checks) and
``flip_pairs`` (the left/right keypoint pairs of the project, which a keypoint model's test-time augmentation
needs). For a public pretrained model the spec has ``public`` (``builder``, ``categories``, ``mapping``,
``task``) instead of ``checkpoint``, ``worker`` and ``build``: torchvision downloads the weights, and
categories missing from the mapping are dropped. A public classification network (#728) also has ``build``
(``model``, ``family``, ``image_size``): the classification worker builds it with its ImageNet weights
(torchvision or timm) and every photo is center-cropped to its input, as ImageNet is evaluated; a public
semantic segmentation network has one too, built by the segmentation worker with torchvision's COCO-VOC
weights, the photo letterboxed to its input. A public Mask R-CNN (instance masks) is a detector here. An
open-vocabulary public model (#625) has ``queries`` (the
texts to look for: the project classes as typed, or the texts written for them) and ``query_classes`` (the
class of each text; older specs: the query itself) in its ``public`` part: ``open_vocab.py`` downloads it from
the Hugging Face Hub and runs it as an engine whose labels are the classes
(the texts of a class are merged back into it).
For a model trained elsewhere (an own model, #728) the spec has ``own`` instead (see ``own_model.py``): the
file is read safely, an ``inspected`` event (``found``, ``needs``) says what it holds, and its ``mapping``
turns its categories into project classes (no ``mapping``: its own category names, for the check run of the
model). An oriented-box (``obb``) own model gives every label ``polygons`` (the four corners of its box,
relative to the image) next to the box around them.

Prints JSON lines on stdout: ``progress`` (``step``/``steps``), one ``prediction`` per image
(``{"id", "labels"}`` in ActiveLabel's label format, coordinates relative to the image; a regression model
gives one label per target with its ``value`` and ``model`` and no ``score``, #712; every other model adds
``signals``, the summary of its confidence that ranks the images to annotate next: see
``activelabel/active_learning/uncertainty.py``, :func:`classification_signals` and :func:`detection_signals`),
then
``done`` (``{"images", "objects"}``), or ``error``. Instance and semantic segmentation models give
every label a ``mask`` (``size`` and run-length ``counts`` of a binary mask of at most
``tiles.MAX_MASK_SIDE`` pixels on its longer side, relative to the whole image): this process has no
OpenCV, ActiveLabel turns the masks into polygons. Preprocessing is the one used to evaluate the
model in training: the resize policy saved with the weights (``options.py``) brings the photo to the model's
input size, with ImageNet normalization for classification and segmentation and values 0..1 for detection;
boxes, keypoints and masks are taken back to the photo with the same policy. A model saved before the policy
existed is read as it was trained: stretched (classification, segmentation), or the photo as it is
(detection, which resized inside the network), like a public model.

With the ``tta`` option (test-time augmentation, #325) every photo is also run flipped left to right and the
two answers are merged (``tta.py``: probabilities and logits averaged, boxes fused, keypoints swapped with
``flip_pairs``); the ``signals`` then summarize the merged answer. A detection checkpoint of Ultralytics
uses Ultralytics' own augmentation instead (``augment=True``, flips and scales). A regression model has no
test-time augmentation.

With ``tile_size`` (tiles, #331; 0 or absent: off) a detection or instance segmentation model runs on
overlapping tiles of that many pixels (``tile_overlap``) instead of the whole photo, and also on the whole
photo when ``tile_full_image`` is true (a photo that fits in one tile is run once); the boxes are taken back
to the photo and merged (``tiles.py``: class-aware, a piece of an object cut by a tile edge joins the whole
box). With test-time augmentation each tile is also flipped. Other kinds of model refuse tiles.
"""

from __future__ import annotations

import importlib
import json
import os
import sys
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torchvision
from PIL import Image, ImageOps
from torchvision.transforms.functional import pil_to_tensor

try:
    from activelabel.training.workers import (
        common,
        hub_download,
        open_vocab,
        options,
        own_model,
        parent_watch,
        safe_load,
        tiles,
        tta,
    )
    from activelabel.training.workers.scores import DETECTION_KINDS
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import common  # type: ignore[no-redef]
    import hub_download  # type: ignore[no-redef]
    import open_vocab  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import own_model  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    import safe_load  # type: ignore[no-redef]
    import tiles  # type: ignore[no-redef]
    import tta  # type: ignore[no-redef]
    from scores import DETECTION_KINDS  # type: ignore[no-redef]

emit = common.emit  # one definition for every worker; a test replaces ``emit`` on the worker's own module

try:
    from activelabel.training.workers import own_decode
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import own_decode  # type: ignore[no-redef]

try:
    from activelabel.training.workers import fitting, run_failures
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    import fitting  # type: ignore[no-redef]
    import run_failures  # type: ignore[no-redef]

try:
    from activelabel.training.workers.predict_labels import (
        MASK_THRESHOLD,
        POINT_THRESHOLD,
        SIGNAL_DIGITS,
        SIGNAL_FLOOR,
        classification_labels,
        classification_signals,
        detection_labels,
        detection_signals,
        regression_labels,
        select_detections,
        semantic_labels,
    )
except ImportError:  # run as a script in the training environment (no ActiveLabel)
    from predict_labels import (  # type: ignore[no-redef]
        MASK_THRESHOLD,
        POINT_THRESHOLD,
        SIGNAL_DIGITS,
        SIGNAL_FLOOR,
        classification_labels,
        classification_signals,
        detection_labels,
        detection_signals,
        regression_labels,
        select_detections,
        semantic_labels,
    )

KINDS = ("classification", "detection", "keypoints", "instance", "obb", "semantic", "regression")
TILE_OVERLAP = 0.2  # overlap of the tiles when the run does not say (the option's default)


def tune_detector(model: Any, threshold: float, opts: dict[str, Any] | None = None) -> None:
    """Set the confidence, NMS IoU and objects per image inside a torchvision detector.

    The detector keeps candidates down to ``threshold`` (its default is 0.05) and applies the per-class NMS
    with ``nms_iou``; it may keep more objects than ``max_detections`` (at least its own default), because
    :func:`select_detections` cuts after the NMS across classes.

    Args:
        model: The torchvision detection network.
        threshold: Lowest confidence kept.
        opts: The run's options (``nms_iou``, ``max_detections``).
    """
    opts = opts or {}
    for owner in (getattr(model, "roi_heads", None), getattr(model, "head", None), model):
        if owner is None:
            continue
        if hasattr(owner, "score_thresh"):
            owner.score_thresh = min(float(owner.score_thresh), threshold)
        if "nms_iou" in opts and hasattr(owner, "nms_thresh"):
            owner.nms_thresh = float(opts["nms_iou"])
        if "max_detections" in opts and hasattr(owner, "detections_per_img"):
            owner.detections_per_img = max(int(owner.detections_per_img), int(opts["max_detections"]))


def instance_masks(probabilities: Any, width: int, height: int, cut: float = MASK_THRESHOLD) -> list[Any]:
    """Boolean masks (reduced to at most ``tiles.MAX_MASK_SIDE`` pixels) of the ``(N, 1, H, W)`` mask output.

    Args:
        probabilities: Tensor of mask probabilities, shape ``(N, 1, H, W)``.
        width: Image width in pixels.
        height: Image height in pixels.
        cut: Probability from which a pixel is inside the object.

    Returns:
        One 2-D boolean array per detection.
    """
    step = tiles.mask_step(width, height)
    return [m[::step, ::step] for m in (probabilities[:, 0] > cut).cpu().numpy()]


def semantic_logits(
    model: Any,
    image: Any,
    size: int,
    mean: Any,
    std: Any,
    device: str,
    policy: str = fitting.LEGACY_RESIZE,
) -> Any:
    """Per-pixel logits of an image, at most ``tiles.MAX_MASK_SIDE`` pixels wide.

    The image is resized to the training size by the resize policy, like in evaluation, and the logits are
    taken back to the (reduced) size of the photo, where the argmax is made (``own_decode.semantic_maps``;
    pixels a center crop cut are background).

    Args:
        model: The segmentation network, already on ``device`` and in eval mode.
        image: RGB ``PIL`` image.
        size: Side of the square the image is resized to for the network.
        mean: Per-channel mean used to normalize the image.
        std: Per-channel standard deviation used to normalize the image.
        device: Torch device name the model is on.
        policy: The resize policy the model was trained with (one of ``fitting.RESIZE_POLICIES``).

    Returns:
        The ``(1, classes, height, width)`` logits tensor on the (reduced) photo.
    """
    width, height = image.size
    step = tiles.mask_step(width, height)
    small = fitting.fit_image(image, size, policy)
    array = (np.asarray(small, dtype="float32") / 255.0 - np.array(mean, dtype="float32")) / np.array(
        std, dtype="float32"
    )
    batch = torch.from_numpy(array.transpose(2, 0, 1).copy()).unsqueeze(0).to(device)
    logits = model(batch)["out"]
    return fitting.unfit_map(logits, width, height, size, policy, (-(-width // step), -(-height // step)))


def detect(
    model: Any,
    image: Any,
    task: str,
    device: str,
    size: int = 0,
    policy: str = "",
    mask_threshold: float = MASK_THRESHOLD,
) -> dict[str, Any]:
    """Run a detector on a photo; boxes, keypoints and masks come back in photo pixels.

    Args:
        model: The detection network, already on ``device`` and in eval mode.
        image: RGB ``PIL`` image.
        task: ``detection``, ``keypoints`` or ``instance``.
        device: Torch device name the model is on.
        size: Side of the square input; 0 gives the photo as it is (the network resizes it).
        policy: The resize policy the model was trained with, used when ``size`` is given.
        mask_threshold: Probability from which a pixel is inside an instance's mask.

    Returns:
        ``boxes`` (``[x1, y1, x2, y2]``), ``labels`` and ``scores`` lists, ``keypoints`` (per detection, its
        ``[x, y, confidence]`` points, or ``None``) and ``masks`` (boolean arrays of at most
        ``tiles.MAX_MASK_SIDE`` pixels, or ``None``).
    """
    width, height = image.size
    shown = fitting.fit_image(image, size, policy) if size else image
    out = model([(pil_to_tensor(shown).float() / 255.0).to(device)])[0]
    boxes = out["boxes"].cpu().numpy()
    points = out["keypoints"].cpu().numpy() if task == "keypoints" and "keypoints" in out else None
    if points is not None and "keypoints_scores" in out:  # the third value becomes each point's confidence
        points = own_decode.scored_points(points, out["keypoints_scores"].cpu().numpy())
    masks = None
    if size:
        boxes = fitting.unfit_boxes(boxes, width, height, size, policy)
        points = None if points is None else fitting.unfit_points(points, width, height, size, policy)
    if task == "instance":
        if size:
            step = tiles.mask_step(width, height)
            grid = (-(-width // step), -(-height // step))
            back = fitting.unfit_map(out["masks"], width, height, size, policy, grid)
            masks = list((back[:, 0] > mask_threshold).cpu().numpy())
        else:
            masks = instance_masks(out["masks"], width, height, mask_threshold)
    return {
        "boxes": boxes.tolist(),
        "labels": out["labels"].cpu().tolist(),
        "scores": out["scores"].cpu().tolist(),
        "keypoints": None if points is None else points.tolist(),
        "masks": masks,
    }


@dataclass
class Inference:
    """How one run predicts on a photo (the network or engine and what it needs).

    Attributes:
        task: kind of task.
        model: the network trained here (or built for an own checkpoint), or None for an engine.
        engine: the engine of an own model (``own_model``), or None.
        device: torch device name.
        size: side of the network's input (0: the photo as it is, for a detector saved before the policy).
        policy: the resize policy.
        transform: the evaluation transform of a classification or regression network, or None.
        mean: per-channel mean of a segmentation network.
        std: per-channel standard deviation of a segmentation network.
        mask_threshold: probability from which a pixel is inside an instance's mask.
        point_threshold: confidence from which a predicted keypoint is marked as visible.
        flip: whether every photo is also run flipped (test-time augmentation done here).
        pairs: the left/right keypoint pairs (None when not known).
        iou: overlap from which boxes of the two views (or of two tiles) are one object.
        tile_size: side of the tiles in pixels (0: the whole photo at once).
        tile_overlap: share of a tile the next one covers again.
        tile_full: also run the whole photo and merge it with the tiles.
        agnostic: tiles merge boxes of different classes too (``class_agnostic_nms``).
        floor: lowest score a tile's detection needs to be kept for the merge.
    """

    task: str
    model: Any
    engine: Any
    device: str
    size: int
    policy: str
    transform: Any = None
    mean: Any = None
    std: Any = None
    mask_threshold: float = MASK_THRESHOLD
    point_threshold: float = POINT_THRESHOLD
    flip: bool = False
    pairs: list[list[int]] | None = None
    iou: float = 0.5
    tile_size: int = 0
    tile_overlap: float = 0.0
    tile_full: bool = False
    agnostic: bool = False
    floor: float = 0.0


def flips(tta: bool, task: str, engine: Any, pairs: list[list[int]] | None) -> bool:
    """How a run does its test-time augmentation: here by flipping, or inside Ultralytics.

    A YOLO detection checkpoint whose engine has Ultralytics' own augmentation gets it switched on
    (``engine.augment``); every other model is flipped here.

    Args:
        tta: whether the run asked for test-time augmentation.
        task: kind of task (a regression or oriented-box model is never flipped).
        engine: the engine of an own model, or None.
        pairs: the project's left/right keypoint pairs (None when not known).

    Returns:
        Whether each photo is also run flipped here.

    Raises:
        ValueError: a keypoint model to flip without the left/right pairs.
    """
    if not tta or task in ("regression", "obb"):  # oriented boxes are not mirrored
        return False
    if getattr(engine, "native_tta", False):
        engine.augment = True  # Ultralytics' own test-time augmentation (flips and scales)
        return False
    if task == "keypoints" and pairs is None:
        raise run_failures.CodedValueError(
            "Test-time augmentation of a keypoint model needs the project's left/right pairs.",
            "tta_needs_flip_pairs",
        )
    return True


def infer(run: Inference, image: Any) -> dict[str, Any]:
    """The raw answer of the model on one photo.

    Args:
        run: how the run predicts.
        image: RGB ``PIL`` image.

    Returns:
        ``probabilities`` and ``logits`` (classification); ``outputs`` (regression); ``boxes``, ``labels``,
        ``scores``, ``keypoints`` and ``masks`` in photo pixels (detection kinds); ``logits``, ``shown``,
        ``classes_map`` and ``confidence`` (semantic segmentation).
    """
    if run.engine is not None:
        return dict(run.engine.run(image))
    if run.task == "semantic":
        logits = semantic_logits(run.model, image, run.size, run.mean, run.std, run.device, run.policy)
        return {"logits": logits, "shown": None, **own_decode.semantic_maps(logits)}
    if run.task in DETECTION_KINDS:
        return detect(run.model, image, run.task, run.device, run.size, run.policy, run.mask_threshold)
    outputs = run.model(run.transform(image).unsqueeze(0).to(run.device))
    if run.task == "regression":
        return {"outputs": outputs[0].cpu().tolist()}
    probabilities = torch.softmax(outputs, dim=1)[0].cpu().tolist()
    return {"probabilities": probabilities, "logits": outputs[0].cpu().tolist()}


def infer_views(run: Inference, image: Any) -> dict[str, Any]:
    """The answer on one photo, merged with the answer on its mirror image when the run flips (#325).

    Args:
        run: how the run predicts.
        image: RGB ``PIL`` image.

    Returns:
        The answer as :func:`infer` gives it.
    """
    found = infer(run, image)
    if not run.flip:
        return found
    flipped = infer(run, ImageOps.mirror(image))
    if run.task in DETECTION_KINDS:
        points = flipped.get("keypoints")
        order = None if run.pairs is None else tta.flip_order(len(points[0]) if points else 0, run.pairs)
        back = tta.mirror_detections(flipped, image.size[0], order)
        return tta.fuse_detections([found, back], run.iou)
    if run.task == "semantic":
        logits = tta.mean_maps(found["logits"], flipped["logits"])
        return {"logits": logits, "shown": found["shown"], **own_decode.semantic_maps(logits, found["shown"])}
    return tta.mean_scores(found, flipped)


def tile_setup(run: Inference, opts: dict[str, Any], floor: float) -> None:
    """Set how a run cuts photos into tiles (#331), refusing a kind of model that cannot be cut.

    Args:
        run: how the run predicts (its ``task`` already known); changed in place.
        opts: the run's options (``tile_size``, ``tile_overlap``, ``tile_full_image``,
            ``class_agnostic_nms``).
        floor: lowest score a detection of a tile needs to be kept for the merge.

    Raises:
        ValueError: tiles asked for a kind of model other than detection or instance segmentation.
    """
    size = int(opts.get("tile_size") or 0)
    if not size:
        return
    if run.task not in tiles.TILE_KINDS:
        raise run_failures.CodedValueError(
            f"Tiles work with detection and instance segmentation models, not {run.task}.",
            "tiles_kind_unsupported",
            task=run.task,
        )
    run.tile_size, run.tile_overlap = size, float(opts.get("tile_overlap", TILE_OVERLAP))
    run.tile_full = bool(opts.get("tile_full_image", False))
    run.agnostic, run.floor = bool(opts.get("class_agnostic_nms", False)), floor


def infer_tiles(run: Inference, image: Any) -> dict[str, Any]:
    """The answer on one photo cut into tiles (#331), merged; with the whole photo when the run asks.

    Args:
        run: how the run predicts (``tile_size`` above 0).
        image: RGB ``PIL`` image.

    Returns:
        ``boxes``, ``labels``, ``scores``, ``keypoints`` (None) and ``masks`` (None, or per object the
        pieces ``tiles.paste`` draws on the photo).
    """
    width, height = image.size
    grid = tiles.tile_grid(width, height, run.tile_size, run.tile_overlap)
    views = [
        tiles.shift_detections(infer_views(run, image.crop(t)), t, width, height, run.floor) for t in grid
    ]
    if run.tile_full and len(grid) > 1:
        views.append(tiles.whole_photo(infer_views(run, image), width, height, run.floor))
    return tiles.merge(views, run.iou, run.agnostic)


def detection_answer(
    run: Inference, image: Any, classes: list[str | None], threshold: float, name: str, opts: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The labels and the confidence summary of a detector on one photo (whole, or by tiles).

    Args:
        run: how the run predicts.
        image: RGB ``PIL`` image.
        classes: project class names (index 0 of the list is class 1); ``None`` marks a class not to write.
        threshold: lowest confidence kept.
        name: name of the saved model, stored in each label.
        opts: the run's options (see :func:`select_detections`).

    Returns:
        The labels (:func:`detection_labels`) and the ``signals`` (:func:`detection_signals`).
    """
    width, height = image.size
    found = infer_tiles(run, image) if run.tile_size else infer_views(run, image)
    boxes, labels, scores = found["boxes"], found["labels"], found["scores"]
    picked = select_detections(boxes, labels, scores, width, height, classes, threshold, opts)
    masks = None if found["masks"] is None else [found["masks"][i] for i in picked]
    if masks is not None and run.tile_size:  # only the objects kept are drawn on the photo
        masks = [tiles.paste(pieces, width, height) for pieces in masks]
    written = detection_labels(
        [boxes[i] for i in picked],
        [labels[i] for i in picked],
        [scores[i] for i in picked],
        width,
        height,
        classes,
        threshold,
        name,
        None if found["keypoints"] is None else [found["keypoints"][i] for i in picked],
        masks,
        None if found.get("polygons") is None else [found["polygons"][i] for i in picked],
        run.point_threshold,
    )
    return written, detection_signals(boxes, labels, scores, width, height, classes, threshold, opts)


@dataclass
class Loaded:
    """A model ready to predict: its kind, network or engine, classes and what its checkpoint records."""

    task: str
    classes: list[str | None]
    model: Any = None
    engine: Any = None
    worker: Any = None
    checkpoint: dict[str, Any] = field(default_factory=dict)


def _public_model(spec: dict[str, Any], device: str, threshold: float) -> Loaded:
    """A public model of the catalog: open-vocabulary, ImageNet, COCO-VOC semantic or a detector.

    Args:
        spec: The job spec (``public`` is set).
        device: Torch device.
        threshold: The lowest confidence kept.

    Returns:
        The model; its categories become project classes through the mapping.
    """
    task, public = str(spec.get("task") or ""), spec["public"]
    if public.get("queries") is not None:
        # an open-vocabulary model (#625): the texts of the project classes are what it looks for, and each
        # text's objects go to its class; it keeps candidates down to the floor of the confidence summary
        owners = list(public.get("query_classes") or public["queries"])
        classes: list[str | None] = list(dict.fromkeys(owners))
        engine = open_vocab.open_engine(
            public["builder"],
            public["queries"],
            device,
            threshold * SIGNAL_FLOOR,
            [classes.index(c) for c in owners],
        )
        return Loaded(task, classes, engine=engine)
    if public.get("task") == "classification":
        # an ImageNet network of the catalog (#728): built by the classification worker
        # (classification_model.py), which downloads its weights; it sees the photo as ImageNet is evaluated
        # (center crop), and its 1000 categories become project classes through the mapping
        networks = importlib.import_module("classification_model")
        model = networks.imagenet_network(public["build"])
        mean, std = networks.normalisation(model)
        size = int(public["build"]["image_size"])
        checkpoint = {"image_size": size, "resize": "center_crop", "mean": mean, "std": std}
        worker = importlib.import_module("classification")  # it gives the transform of the photo
        classes = [public["mapping"].get(c) for c in public["categories"]]
        return Loaded(task, classes, model, None, worker, checkpoint)
    if public.get("task") == "semantic":
        # a semantic network of the catalog with torchvision's COCO-VOC weights (#728): built by the
        # segmentation worker (segmentation_model.py), which downloads them; the photo is letterboxed (its
        # shape kept) with the ImageNet normalization, and channel 0 is the background, so the categories
        # after it become project classes
        data = importlib.import_module("segmentation_data")
        model = importlib.import_module("segmentation_model").voc_network(public["build"])
        size = int(public["build"]["image_size"])
        checkpoint = {"image_size": size, "resize": "letterbox", "mean": data.MEAN, "std": data.STD}
        classes = [public["mapping"].get(c) for c in public["categories"][1:]]
        return Loaded(task, classes, model, None, None, checkpoint)
    # a public pretrained detector (also keypoints, instance masks): torchvision downloads its weights (into
    # the run's temporary folder, removed afterwards); its categories become project classes through the
    # mapping
    model = getattr(torchvision.models.detection, public["builder"])(weights="DEFAULT")
    return Loaded(task, [public["mapping"].get(c) for c in public["categories"][1:]], model)


def _trained_model(spec: dict[str, Any]) -> Loaded:
    """A model trained by ActiveLabel: its worker builds the network, ``best.pt`` gives the weights.

    Args:
        spec: The job spec (``checkpoint``, ``worker``, ``build`` and ``classes``).

    Returns:
        The model.

    Raises:
        ValueError: The weights do not match the network, or a regression model has no mean and spread of
            its targets.
    """
    task = str(spec.get("task") or "")
    # a regression network is a classification network with one output per target (#619)
    worker = importlib.import_module("classification" if task == "regression" else spec["worker"])
    # never weights_only=False: best.pt may come from an imported package (#1658)
    checkpoint = safe_load.load_checkpoint(spec["checkpoint"])
    # a transformers detector trained before ``imagenet_input`` was recorded had ImageNet-normalized input
    imagenet = checkpoint.get("imagenet_input", True)
    build = {
        **spec["build"],
        "num_keypoints": checkpoint.get("num_keypoints") or 0,
        "imagenet_input": imagenet,
    }
    built = worker.build_model(build, False)
    model = built[0] if isinstance(built, tuple) else built
    result = model.load_state_dict(checkpoint["state_dict"], strict=False)
    bad = [k for k in result.missing_keys if not k.endswith("num_batches_tracked")]
    if bad or [k for k in result.unexpected_keys if not k.startswith("aux_classifier.")]:
        raise run_failures.CodedValueError(
            "The weights do not match the network.", "predict_weights_mismatch"
        )
    if task == "regression" and not (checkpoint.get("target_mean") and checkpoint.get("target_std")):
        raise run_failures.CodedValueError(
            "This regression model has no mean and spread of its targets: train it again.",
            "regression_no_target_stats",
        )
    return Loaded(task, list(spec["classes"]), model, None, worker, checkpoint)


def _load(spec: dict[str, Any], device: str, threshold: float) -> Loaded | None:
    """The model of the run: one trained elsewhere, a public one or one trained by ActiveLabel.

    Args:
        spec: The job spec.
        device: Torch device.
        threshold: The lowest confidence kept.

    Returns:
        The model, with the classes not chosen for the run dropped; None when a model trained elsewhere
        needs more answers first (nothing runs).

    Raises:
        ValueError: The task is not supported, or the model cannot be used (see :func:`_trained_model`).
    """
    own, public = spec.get("own"), spec.get("public")
    if own:  # a model trained elsewhere (#728): read safely, then run by its engine or a training worker
        opened = own_model.open_model(own, device, threshold)
        emit("inspected", found=opened.found, needs=opened.needs)
        if opened.found.get("device_used"):  # asked for a GPU, ran on the CPU (an ONNX file): say so (#3500)
            emit("device", used=opened.found["device_used"])
        if opened.needs:  # the person must say more about the model first: nothing runs
            return None
        mapping = own.get("mapping")  # none while the model is checked: its own category names
        classes: list[str | None] = [c if mapping is None else mapping.get(c) for c in opened.categories]
        loaded = Loaded(opened.kind, classes, opened.network, opened.engine, opened.worker, opened.meta)
        if loaded.task not in KINDS:
            raise run_failures.CodedValueError(
                f"Pre-annotation with {loaded.task} models is not available yet.",
                "preannotation_kind_unsupported",
                task=loaded.task,
            )
    elif public:
        loaded = _public_model(spec, device, threshold)
    else:
        loaded = _trained_model(spec)
    keep = spec.get("keep")
    if (
        keep is not None
    ):  # classes not chosen for the run are dropped like categories the project does not use
        loaded.classes = [c if c in keep else None for c in loaded.classes]
    return loaded


def _inference(spec: dict[str, Any], loaded: Loaded, device: str, opts: dict[str, Any]) -> Inference:
    """How the photos go through the model: size, resize policy, normalization, flips, tiles and masks.

    Args:
        spec: The job spec.
        loaded: The model.
        device: Torch device.
        opts: The inference options of the run.

    Returns:
        The inference settings.

    Raises:
        ValueError: A keypoint model's test-time augmentation has no left/right pairs, or tiles were asked
            for a model that is not a detector or an instance segmentation model.
    """
    task, engine, checkpoint, threshold = (
        loaded.task,
        loaded.engine,
        loaded.checkpoint,
        float(spec["threshold"]),
    )
    if engine is None:
        loaded.model.to(device).eval()
        if task in DETECTION_KINDS:
            tune_detector(loaded.model, threshold, opts)
    # the resize policy saved with the weights; a model saved before it existed has none
    policy = str(checkpoint.get("resize") or "")
    size = int(checkpoint.get("image_size") or 0) if policy else 0
    run = Inference(task, None if engine is not None else loaded.model, engine, device, size, policy)
    if engine is None and task not in DETECTION_KINDS:
        worker = loaded.worker
        run.size = int(checkpoint.get("image_size") or spec["build"]["params"]["image_size"])
        run.policy = policy or fitting.LEGACY_RESIZE
        run.mean, run.std = checkpoint.get("mean") or worker.MEAN, checkpoint.get("std") or worker.STD
        if task in ("classification", "regression"):
            run.transform = worker.eval_transform(run.size, run.policy, run.mean, run.std)
    run.mask_threshold = float(opts.get("mask_threshold", MASK_THRESHOLD))
    run.point_threshold = float(opts.get("point_threshold", POINT_THRESHOLD))
    if hasattr(engine, "mask_threshold"):  # an own segmentation model draws its masks itself
        engine.mask_threshold = run.mask_threshold
    run.iou, run.pairs = float(opts.get("nms_iou", 0.5)), spec.get("flip_pairs")
    run.flip = flips(bool(opts.get("tta")), task, engine, run.pairs)
    tile_setup(run, opts, threshold * SIGNAL_FLOOR)
    return run


def _answer(
    spec: dict[str, Any], run: Inference, loaded: Loaded, image: Any, opts: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The labels of one photo, and what goes with them (signals, logits).

    Args:
        spec: The job spec.
        run: The inference settings.
        loaded: The model.
        image: The photo (RGB, EXIF rotation applied).
        opts: The inference options of the run.

    Returns:
        The labels and the extra fields of the ``prediction`` event.
    """
    task, classes, threshold, name = loaded.task, loaded.classes, float(spec["threshold"]), str(spec["model"])
    extra: dict[str, Any] = {}
    # with TTA: the merged answer (a detector's is made by detection_answer, also by tiles)
    found = {} if task in DETECTION_KINDS else infer_views(run, image)
    if task == "semantic":
        labels = semantic_labels(found["classes_map"], found["confidence"], classes, threshold, name)
        extra["signals"] = {"confidence": round(float(np.mean(found["confidence"])), SIGNAL_DIGITS)}
    elif task in DETECTION_KINDS:  # the signals summarize the merged answer too
        labels, extra["signals"] = detection_answer(run, image, classes, threshold, name, opts)
    elif task == "regression":
        checkpoint = loaded.checkpoint
        names = [c or "" for c in classes]
        labels = regression_labels(
            found["outputs"], names, checkpoint["target_mean"], checkpoint["target_std"], name
        )
    else:
        margin = float(opts.get("margin", 0.0))
        labels = classification_labels(
            found["probabilities"], [c or "" for c in classes], threshold, name, margin
        )
        extra["signals"] = classification_signals(found["probabilities"])
        if spec.get("logits"):  # the label checks (mistakenness, hardness) read the raw outputs
            extra["logits"] = [float(x) for x in found["logits"]]
    return labels, extra


def predict(spec: dict[str, Any]) -> dict[str, int]:
    """Run the model over every item, emitting one ``prediction`` per image.

    Args:
        spec: The job spec (see the module docstring).

    Returns:
        Totals ``{"images", "objects", "unreadable"}``: images with at least one label, labels, and
        files that could not be read.

    Raises:
        ValueError: The task is not supported, the weights do not match the network, a regression model
            has no mean and spread of its targets, a keypoint model's test-time augmentation has no
            left/right pairs, or tiles were asked for a model that is not a detector or an instance
            segmentation model.
    """
    task, own = str(spec.get("task") or ""), spec.get("own")
    if not own and task not in KINDS:
        raise run_failures.CodedValueError(
            f"Pre-annotation with {task} models is not available yet.",
            "preannotation_kind_unsupported",
            task=task,
        )
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    loaded = _load(spec, device, float(spec["threshold"]))
    if loaded is None:
        return {"images": 0, "objects": 0, "unreadable": 0}
    opts = dict(spec.get("options") or {})
    run = _inference(spec, loaded, device, opts)
    items = spec["items"]
    totals = {"images": 0, "objects": 0, "unreadable": 0}
    with torch.no_grad():
        for step, item in enumerate(items, start=1):
            try:
                with Image.open(item["path"]) as opened:
                    # boxes must fit the photo as shown (EXIF rotation applied), like the labels
                    image = (ImageOps.exif_transpose(opened) or opened).convert("RGB")
            except (OSError, ValueError) as exc:  # a corrupt or missing file: the others go on
                totals["unreadable"] += 1
                emit("skipped", id=item["id"], message=str(exc) or type(exc).__name__)
                emit("progress", step=step, steps=len(items))
                continue
            labels, extra = _answer(spec, run, loaded, image, opts)
            totals["images"] += 1 if labels else 0
            totals["objects"] += len(labels)
            emit("prediction", id=item["id"], labels=labels, **extra)
            emit("progress", step=step, steps=len(items))
    return totals


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        totals = predict(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        emit("error", message=str(exc) or type(exc).__name__, **run_failures.coded(exc))
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=totals)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    hub_download.install(torch.hub)  # a cut download of pretrained weights goes on (#3437)
    sys.exit(main(sys.argv))
