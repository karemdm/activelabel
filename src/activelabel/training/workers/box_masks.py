"""Instance masks from the boxes of the images with SAM 2.1 (run by ActiveLabel in the training env, #626).

Usage: ``python box_masks.py spec.json``. The spec has ``checkpoint`` (a SAM 2.1 repository of the Hugging
Face Hub, such as ``facebook/sam2.1-hiera-small``), ``device`` (``auto``, ``cpu``, ``cuda:N`` or ``mps``) and
``items`` (``[{"id", "path", "boxes": [{"label", "bbox"}]}]``, each ``bbox`` relative ``[x, y, width,
height]``). ``transformers`` downloads the weights into the job's temporary folder (``HF_HOME``), removed
afterwards, like every download of a run.

Each box is the prompt of one object: SAM answers with one mask per box (``multimask_output`` off) and the
quality it predicts for it (``iou_scores``), which becomes the score of the suggestion. The boxes of an image
go through the network together, so the image is encoded once.

Prints JSON lines on stdout: ``progress`` (``step``/``steps``), one ``masks`` per image (``{"id", "objects":
[{"label", "bbox", "score", "mask"}]}``, the ``label`` and ``bbox`` as they were sent and ``mask`` the
run-length form of a binary mask of at most ``MAX_MASK_SIDE`` pixels on its longer side, relative to the whole
image: this process has no OpenCV, ActiveLabel turns the masks into polygons), ``skipped``
(``{"id", "message"}``) for a file that cannot be read, then ``done`` (``{"images", "objects"}``), or
``error``.

For a video the spec has ``frames`` instead of ``items`` (``[{"id", "path", "boxes": [{"label", "bbox",
"track"}]}]``, the frames in the order of the video from the first key frame on): the SAM 2.1 video
predictor (``Sam2VideoModel``) reads them one by one (streaming, so only a few frames are kept in memory);
the boxes of a frame are the prompts of the objects of their ``track`` there, and every object is followed
through the next frames. Each frame prints a ``masks`` event whose objects are ``{"label", "track",
"score", "mask"}`` (the ``score`` is the probability SAM gives that the object is in the frame; an object it
no longer sees has an empty mask).
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any

import torch
from PIL import Image, ImageOps

try:
    from activelabel.training.workers import hf_models, options, parent_watch, predict_labels, tiles
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import hf_models  # type: ignore[no-redef]
    import options  # type: ignore[no-redef]
    import parent_watch  # type: ignore[no-redef]
    import predict_labels  # type: ignore[no-redef]
    import tiles  # type: ignore[no-redef]

#: Most boxes sent through the network at once (the image is encoded again for the next ones).
BOXES_PER_PASS = 64
#: Past frames whose memory a video keeps for each object (SAM 2.1 looks back 7 frames, its pointers 16).
VIDEO_MEMORY = 16


def emit(event: str, **fields: Any) -> None:
    """One JSON line for ActiveLabel.

    Args:
        event: Event name (``progress``, ``masks``, ``skipped``, ``done`` or ``error``).
        **fields: Extra fields of the JSON object.
    """
    print(json.dumps({"event": event, **fields}), flush=True)


def load_sam(checkpoint: str) -> tuple[Any, Any]:
    """The SAM 2.1 network and its processor.

    Args:
        checkpoint: Repository of the Hugging Face Hub (the weights are downloaded the first time).

    Returns:
        ``(model, processor)``.

    Raises:
        ValueError: ``transformers`` is missing from the training environment.
    """
    if hf_models.transformers is None:
        raise ValueError("SAM needs the 'transformers' package in the training environment.")
    tf = hf_models.transformers
    return tf.Sam2Model.from_pretrained(checkpoint), tf.Sam2Processor.from_pretrained(checkpoint)


def load_sam_video(checkpoint: str) -> tuple[Any, Any]:
    """The SAM 2.1 video predictor and its processor.

    Args:
        checkpoint: Repository of the Hugging Face Hub (the weights are downloaded the first time).

    Returns:
        ``(model, processor)``.

    Raises:
        ValueError: ``transformers`` is missing from the training environment, or has no SAM 2 video model.
    """
    tf = hf_models.transformers
    if tf is None or not hasattr(tf, "Sam2VideoModel"):
        raise ValueError(
            "SAM 2 video needs the 'transformers' package (with Sam2VideoModel) in the training environment."
        )
    return tf.Sam2VideoModel.from_pretrained(checkpoint), tf.Sam2VideoProcessor.from_pretrained(checkpoint)


def read_image(path: str) -> Any:
    """An image file as RGB, turned as it is shown (EXIF rotation applied, as the labels are).

    Args:
        path: The image file.

    Returns:
        The PIL image in RGB.
    """
    with Image.open(path) as opened:
        return (ImageOps.exif_transpose(opened) or opened).convert("RGB")


def pixel_box(bbox: list[float], width: int, height: int) -> list[float]:
    """A relative ``[x, y, width, height]`` box as the corners in pixels SAM reads.

    Args:
        bbox: The relative box.
        width: Image width in pixels.
        height: Image height in pixels.

    Returns:
        ``[x1, y1, x2, y2]`` in pixels, inside the image.
    """
    x, y, w, h = (float(v) for v in bbox[:4])
    x1, y1 = min(max(x, 0.0), 1.0) * width, min(max(y, 0.0), 1.0) * height
    x2, y2 = min(max(x + w, 0.0), 1.0) * width, min(max(y + h, 0.0), 1.0) * height
    return [x1, y1, x2, y2]


def segment(
    model: Any, processor: Any, image: Any, boxes: list[dict[str, Any]], device: str
) -> list[dict[str, Any]]:
    """The mask of each box of one image.

    Args:
        model: The SAM 2.1 network (on ``device``, in evaluation mode).
        processor: Its processor.
        image: The PIL image in RGB.
        boxes: ``[{"label", "bbox"}]`` with relative boxes.
        device: The torch device of the network.

    Returns:
        One ``{"label", "bbox", "score", "mask"}`` per box, in the same order.
    """
    width, height = image.size
    step = tiles.mask_step(width, height)
    out: list[dict[str, Any]] = []
    for start in range(0, len(boxes), BOXES_PER_PASS):
        part = boxes[start : start + BOXES_PER_PASS]
        prompts = [[pixel_box(b["bbox"], width, height) for b in part]]
        inputs = processor(images=image, input_boxes=prompts, return_tensors="pt").to(device)
        with torch.no_grad():
            answer = model(**inputs, multimask_output=False)
        masks = processor.post_process_masks(answer.pred_masks.cpu(), inputs["original_sizes"].cpu())[0]
        scores = answer.iou_scores.cpu()[0, :, 0]
        for box, mask, score in zip(part, masks, scores, strict=True):
            out.append(
                {
                    "label": box["label"],
                    "bbox": box["bbox"],
                    "score": round(min(max(float(score), 0.0), 1.0), 4),
                    "mask": predict_labels.encode_mask(mask[0].numpy()[::step, ::step]),
                }
            )
    return out


def forget(session: Any, frame_idx: int) -> None:
    """Free what a streamed video no longer needs once a frame is done.

    That is the frame's pixels, its high-resolution masks and the memory of frames older than ``VIDEO_MEMORY``
    (the last prompted frame of each object stays).

    Args:
        session: The video inference session.
        frame_idx: The frame just done.
    """
    session.processed_frames.pop(frame_idx, None)
    for outputs in session.output_dict_per_obj.values():
        for kind in ("cond_frame_outputs", "non_cond_frame_outputs"):
            frames = outputs[kind]
            if frame_idx in frames:
                frames[frame_idx].pop("high_res_masks", None)
            keep = max(frames, default=None) if kind == "cond_frame_outputs" else None
            for old in [k for k in frames if k < frame_idx - VIDEO_MEMORY and k != keep]:
                del frames[old]


def track_frame(
    model: Any,
    processor: Any,
    session: Any,
    frame_idx: int,
    image: Any,
    boxes: list[dict[str, Any]],
    labels: dict[int, str],
) -> list[dict[str, Any]]:
    """Add the prompts of one frame of a video and follow every object into it.

    Args:
        model: The SAM 2.1 video predictor (in evaluation mode).
        processor: Its processor.
        session: The video inference session (streaming).
        frame_idx: Index of the frame in the session.
        image: The PIL frame in RGB.
        boxes: The prompts of this frame, ``[{"label", "bbox", "track"}]``.
        labels: Track id -> class, updated with the prompts.

    Returns:
        One ``{"label", "track", "score", "mask"}`` per object followed so far; empty before the first prompt.
    """
    width, height = image.size
    if boxes:
        labels.update({int(b["track"]): b["label"] for b in boxes})
        processor.add_inputs_to_inference_session(
            inference_session=session,
            frame_idx=frame_idx,
            obj_ids=[int(b["track"]) for b in boxes],
            input_boxes=[[pixel_box(b["bbox"], width, height) for b in boxes]],
            original_size=(height, width),
        )
    if not session.get_obj_num():
        return []
    inputs = processor(images=image, device=session.inference_device, return_tensors="pt")
    with torch.no_grad():
        answer = model(inference_session=session, frame_idx=frame_idx, frame=inputs.pixel_values[0])
    masks = processor.post_process_masks([answer.pred_masks.cpu()], original_sizes=[[height, width]])[0]
    scores = torch.sigmoid(answer.object_score_logits.float().cpu().reshape(-1))
    step = tiles.mask_step(width, height)
    found = [
        {
            "label": labels[int(track)],
            "track": int(track),
            "score": round(float(score), 4),
            "mask": predict_labels.encode_mask(mask[0].numpy()[::step, ::step]),
        }
        for track, mask, score in zip(answer.object_ids, masks, scores, strict=True)
    ]
    forget(session, frame_idx)
    return found


def run_video(spec: dict[str, Any]) -> dict[str, int]:
    """Propagate the prompts of the key frames through the frames and print one ``masks`` event per frame.

    Args:
        spec: The job spec with ``frames`` (see the module docstring).

    Returns:
        Totals ``{"images", "objects"}`` (frames with a ``masks`` event, objects in them).
    """
    model, processor = load_sam_video(str(spec["checkpoint"]))
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    model.to(device).eval()
    session = processor.init_video_session(inference_device=device, dtype=torch.float32)
    frames = spec["frames"]
    labels: dict[int, str] = {}
    images = objects = fed = 0
    for step, frame in enumerate(frames, start=1):
        try:
            image = read_image(frame["path"])
        except (OSError, ValueError) as exc:  # a corrupt or missing frame: the others go on
            emit("skipped", id=frame["id"], message=str(exc) or type(exc).__name__)
        else:
            found = track_frame(model, processor, session, fed, image, frame["boxes"], labels)
            fed += 1
            if found:
                emit("masks", id=frame["id"], objects=found)
                images += 1
                objects += len(found)
        emit("progress", step=step, steps=len(frames))
    return {"images": images, "objects": objects}


def run(spec: dict[str, Any]) -> dict[str, int]:
    """Segment the boxes of every readable item and print one ``masks`` event per image.

    A spec with ``frames`` is a video: see :func:`run_video`.

    Args:
        spec: The job spec (see the module docstring).

    Returns:
        Totals ``{"images", "objects"}``.
    """
    if "frames" in spec:
        return run_video(spec)
    model, processor = load_sam(str(spec["checkpoint"]))
    device = options.pick_device(torch, str(spec.get("device") or "auto"))
    model.to(device).eval()
    items = spec["items"]
    images = objects = 0
    for step, item in enumerate(items, start=1):
        try:
            image = read_image(item["path"])
        except (OSError, ValueError) as exc:  # a corrupt or missing file: the others go on
            emit("skipped", id=item["id"], message=str(exc) or type(exc).__name__)
        else:
            found = segment(model, processor, image, item["boxes"], device)
            emit("masks", id=item["id"], objects=found)
            images += 1
            objects += len(found)
        emit("progress", step=step, steps=len(items))
    return {"images": images, "objects": objects}


def main(argv: list[str]) -> int:
    """Entry point.

    Args:
        argv: Command line; ``argv[1]`` is the path of the spec JSON file.

    Returns:
        Process exit code: 0 on success, 1 after an ``error`` event.
    """
    try:
        spec = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
        totals = run(spec)
    except Exception as exc:  # noqa: BLE001 - reported to ActiveLabel as an event
        emit("error", message=str(exc) or type(exc).__name__)
        print(traceback.format_exc(), file=sys.stderr, flush=True)
        return 1
    emit("done", results=totals)
    return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    parent_watch.start()
    sys.exit(main(sys.argv))
