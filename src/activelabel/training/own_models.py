"""Own models: a model trained elsewhere, uploaded to pre-annotate (#728, docs/PREANNOTATE.md).

This is the bridge for models trained outside ActiveLabel (for example in a separate research project): the
weights become a saved model of the project (``source: "own"``) that pre-annotates like the others once a
check run on a few of the project's images worked. Formats (``FORMATS``):

- ``checkpoint``: a PyTorch file (``.pt``, ``.pth``, ``.ckpt``) or a ``.safetensors`` file with the weights of
  an architecture of the catalogue (torchvision, timm or segmentation-models-pytorch): a bare ``state_dict``,
  ``{"state_dict": ...}`` or a checkpoint saved by ActiveLabel (which names its architecture and classes);
- ``ultralytics``: a YOLO ``.pt`` of Ultralytics (detection, pose, classification, segmentation or oriented
  boxes: OBB, written as four-point polygons, so only in a segmentation project);
- ``onnx``: an ``.onnx`` file, read by the layout of its outputs (an Ultralytics export, a raw YOLO output, a
  torchvision-style detector, or a classifier or semantic segmentation network with one output: see
  ``workers/own_model.py``);
- ``hf``: a Hugging Face model, as a ``.zip`` of its folder (``config.json``, ``preprocessor_config.json`` and
  ``.safetensors`` weights) or as a Hub id (downloaded into the temporary folder of each use, like a public
  model).

An uploaded file is untrusted. The app process never unpickles it and never runs code from it: it reads bytes
(a ``.pt`` is told apart, and an Ultralytics network's kind of task told, by searching its pickle for
Ultralytics module and class names), JSON (``config.json``, the
header of a ``.safetensors`` file) and the listing of a zip, whose entries are checked before anything is
written (no absolute path, no ``..``, no link, only JSON, text and ``.safetensors`` files, limited count and
size). The training environment opens the weights with ``torch.load(weights_only=True)`` (Ultralytics: only
classes of ``ultralytics`` and ``torch.nn`` are allowed), safetensors, onnxruntime, or ``transformers`` with
``use_safetensors=True`` and no remote code (see ``workers/own_model.py``).
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import stat
import struct
import zipfile
from collections.abc import Iterable
from pathlib import Path, PurePosixPath
from typing import Any, BinaryIO

from activelabel.core.errors import CodedError
from activelabel.labels.tasks import Task
from activelabel.preannotate import KIND_TASK
from activelabel.training.catalog import ModelSpec, get_model

FORMATS = ("checkpoint", "ultralytics", "onnx", "hf")
#: File name of the weights inside the model's folder, per kind of upload.
FILES = {".pt": "weights.pt", ".safetensors": "weights.safetensors", ".onnx": "model.onnx", ".zip": "hf"}
#: Upload suffixes and the name they are kept under (``.pth`` and ``.ckpt`` are PyTorch files too).
SUFFIXES = {
    ".pt": ".pt",
    ".pth": ".pt",
    ".ckpt": ".pt",
    ".safetensors": ".safetensors",
    ".onnx": ".onnx",
    ".zip": ".zip",
}
#: Kinds of task each format can pre-annotate.
FORMAT_KINDS: dict[str, tuple[str, ...]] = {
    "checkpoint": ("classification", "detection", "keypoints", "instance", "semantic"),
    "ultralytics": ("classification", "detection", "keypoints", "instance", "obb"),
    "onnx": ("classification", "detection", "keypoints", "instance", "obb", "semantic"),
    "hf": ("classification", "detection", "semantic"),
}
#: Catalogue families whose architectures a ``checkpoint`` can name (YOLO and transformers have their
# formats).
CHECKPOINT_FAMILIES = ("torchvision", "timm", "smp")
#: Training-environment packages each format needs (a checkpoint: those of its architecture).
PACKAGES: dict[str, tuple[str, ...]] = {
    "ultralytics": ("torch", "torchvision", "ultralytics"),
    "onnx": ("torch", "torchvision", "onnxruntime"),
    "hf": ("torch", "torchvision", "transformers"),
}
#: The Hugging Face model class suffixes ActiveLabel can run, and the kind of task of each.
HF_KINDS = {
    "ForImageClassification": "classification",
    "ForObjectDetection": "detection",
    "ForSemanticSegmentation": "semantic",
}
MAX_FILE_BYTES = 2 * 1024**3  # the largest upload (a file, or a zip of a Hugging Face folder)
MAX_UNZIPPED_BYTES = 4 * 1024**3  # what a zip may hold once extracted
MAX_ZIP_FILES = 200
MAX_JSON_BYTES = 10 * 1024**2  # config.json, preprocessor_config.json, a .safetensors header
MAX_PICKLE_SCAN = 64 * 1024**2  # bytes of a .pt searched for the Ultralytics module names
#: Ultralytics network classes (as a pickle names them, protocol 2 or 4) and the kind of task of each.
ULTRALYTICS_CLASSES = re.compile(rb"ultralytics\.nn\.tasks(?:\n|\x94?\x8c.)(\w+Model)\b", re.DOTALL)
ULTRALYTICS_KINDS = {
    "DetectionModel": "detection",
    "PoseModel": "keypoints",
    "ClassificationModel": "classification",
    "SegmentationModel": "instance",
    "OBBModel": "obb",
}
HF_SUFFIXES = (".json", ".safetensors", ".txt", ".md")
HUB_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")
MAX_TEXT = 500  # name, licence and source are cut to this length
MIN_SIZE, MAX_SIZE = 16, 4096  # input side in pixels
MAX_CATEGORIES = 5000
RESIZES = ("stretch", "letterbox", "center_crop")
IMAGENET = {"mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225]}
NO_NORMALISATION = {"mean": [0.0, 0.0, 0.0], "std": [1.0, 1.0, 1.0]}
CHECK_IMAGES = 4  # images of the project a check runs the model on
#: Fields of the card that change how the model runs: a change asks for a new check.
RUN_FIELDS = ("format", "model", "task_kind", "categories", "input", "num_keypoints", "hub")
CHUNK = 1024 * 1024


class OwnModelError(CodedError):
    """A readable reason why an own model cannot be added, changed or used (with a code)."""


def format_suffix(filename: str) -> str:
    """The suffix an uploaded file is kept under.

    Args:
        filename: name of the uploaded file.

    Returns:
        ``.pt``, ``.safetensors``, ``.onnx`` or ``.zip``.

    Raises:
        OwnModelError: ``own_model_file_type`` for any other kind of file.
    """
    suffix = SUFFIXES.get(Path(filename or "").suffix.lower())
    if suffix is None:
        raise OwnModelError(
            "own_model_file_type",
            "Send a .pt, .pth, .ckpt, .safetensors, .onnx or .zip (Hugging Face folder) file.",
            name=Path(filename or "").name,
        )
    return suffix


def save_stream(stream: BinaryIO, target: Path, limit: int = MAX_FILE_BYTES) -> int:
    """Copy an upload to a file, stopping at the size limit (the partial file is removed).

    Args:
        stream: the uploaded data.
        target: file to write.
        limit: largest size accepted, in bytes.

    Returns:
        The size written.

    Raises:
        OwnModelError: ``own_model_too_large`` when the upload is larger than ``limit``.
    """
    size = 0
    with target.open("wb") as out:
        while chunk := stream.read(CHUNK):
            size += len(chunk)
            if size > limit:
                break
            out.write(chunk)
    if size > limit:
        target.unlink(missing_ok=True)
        raise OwnModelError(
            "own_model_too_large",
            f"The file is larger than {limit // 1024**2} MB.",
            mb=limit // 1024**2,
        )
    if size == 0:
        target.unlink(missing_ok=True)
        raise OwnModelError("own_model_empty", "The file is empty.")
    return size


def _scan(data: bytes) -> bool:
    """Whether some pickle bytes name an Ultralytics module.

    Args:
        data: bytes of a pickle.

    Returns:
        True when ``ultralytics.nn`` appears in them.
    """
    return b"ultralytics.nn" in data


def _pickle_bytes(path: Path) -> bytes:
    """The bytes of the pickle of a PyTorch file (its ``data.pkl`` in the zip format), read but not unpickled.

    Args:
        path: the ``.pt`` file.

    Returns:
        At most ``MAX_PICKLE_SCAN`` bytes (none when the zip has no such pickle, or a larger one).
    """
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as archive:
            for info in archive.infolist():
                if info.filename.endswith("data.pkl") and info.file_size <= MAX_PICKLE_SCAN:
                    return archive.read(info)
        return b""
    with path.open("rb") as handle:
        return handle.read(MAX_PICKLE_SCAN)


def is_ultralytics(path: Path) -> bool:
    """Whether a PyTorch file is an Ultralytics checkpoint, by its bytes only (nothing is unpickled).

    Args:
        path: the ``.pt`` file.

    Returns:
        True when the pickle of the file names Ultralytics modules.
    """
    return _scan(_pickle_bytes(path))


def ultralytics_kind(data: bytes) -> str:
    """The kind of task of an Ultralytics checkpoint, by the network class its pickle names.

    Args:
        data: bytes of the pickle.

    Returns:
        A kind of ``ULTRALYTICS_KINDS`` when the pickle names exactly one of those classes, else ``""``.
    """
    kinds = {ULTRALYTICS_KINDS.get(m.decode("ascii", "replace")) for m in ULTRALYTICS_CLASSES.findall(data)}
    kinds.discard(None)
    return str(kinds.pop()) if len(kinds) == 1 else ""


def safetensors_header(path: Path) -> dict[str, Any]:
    """The JSON header of a ``.safetensors`` file (names, shapes and types of the tensors; no tensor is read).

    Args:
        path: the file.

    Returns:
        The header (``__metadata__`` and one entry per tensor).

    Raises:
        OwnModelError: ``own_model_unreadable`` when the file is not a safetensors file.
    """
    with path.open("rb") as handle:
        start = handle.read(8)
        length = struct.unpack("<Q", start)[0] if len(start) == 8 else 0
        if not 1 < length <= min(MAX_JSON_BYTES, path.stat().st_size - 8):
            raise OwnModelError("own_model_unreadable", "This is not a safetensors file.")
        try:
            header = json.loads(handle.read(length))
        except ValueError:
            header = None
    if not isinstance(header, dict):
        raise OwnModelError("own_model_unreadable", "This is not a safetensors file.")
    return header


def _zip_member(info: zipfile.ZipInfo) -> PurePosixPath:
    """The checked relative path of a zip entry.

    Args:
        info: the entry.

    Returns:
        Its path.

    Raises:
        OwnModelError: ``own_model_zip_unsafe`` for an absolute path, ``..``, a drive or a link;
            ``own_model_zip_file_type`` for a file that is not JSON, text or safetensors.
    """
    name = info.filename.replace("\\", "/")
    path = PurePosixPath(name)
    is_link = stat.S_ISLNK(info.external_attr >> 16)
    if name.startswith("/") or ":" in name or ".." in path.parts or is_link:
        raise OwnModelError("own_model_zip_unsafe", "The zip has an unsafe path.", name=name)
    if not info.is_dir() and path.suffix.lower() not in HF_SUFFIXES:
        raise OwnModelError(
            "own_model_zip_file_type",
            f"The zip may only hold JSON, text and .safetensors files (no code, no pickled weights): {name}.",
            name=name,
        )
    return path


def extract_hf_zip(archive_path: Path, target: Path) -> int:
    """Extract the zip of a Hugging Face model folder, after checking every entry.

    A zip of the folder itself (one top folder holding everything) is extracted without that folder.

    Args:
        archive_path: the uploaded zip.
        target: folder to create with the files.

    Returns:
        The bytes extracted.

    Raises:
        OwnModelError: a damaged or unsafe zip, too many or too large files, or no ``config.json`` or no
            ``.safetensors`` weights.
    """
    try:
        archive = zipfile.ZipFile(archive_path)
    except zipfile.BadZipFile:
        raise OwnModelError("own_model_unreadable", "The zip file is damaged.") from None
    with archive:
        infos = [i for i in archive.infolist() if not i.is_dir()]
        paths = [_zip_member(i) for i in infos]
        if len(infos) > MAX_ZIP_FILES:
            raise OwnModelError("own_model_zip_too_many", "The zip has too many files.", most=MAX_ZIP_FILES)
        tops = {p.parts[0] for p in paths if len(p.parts) > 1}
        strip = 1 if len(tops) == 1 and all(len(p.parts) > 1 for p in paths) else 0
        names = [PurePosixPath(*p.parts[strip:]) for p in paths]
        if "config.json" not in {str(n) for n in names} or not any(n.suffix == ".safetensors" for n in names):
            raise OwnModelError(
                "own_model_zip_not_hf",
                "The zip must hold a Hugging Face model folder: config.json and .safetensors weights.",
            )
        target.mkdir(parents=True)
        total = 0
        for info, name in zip(infos, names, strict=True):
            out = target.joinpath(*name.parts)
            out.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, out.open("wb") as sink:
                while chunk := source.read(CHUNK):
                    total += len(chunk)
                    if total > MAX_UNZIPPED_BYTES:
                        raise OwnModelError(
                            "own_model_zip_too_large",
                            "The zip holds too much data once extracted.",
                            mb=MAX_UNZIPPED_BYTES // 1024**2,
                        )
                    sink.write(chunk)
    return total


def _json_file(path: Path) -> dict[str, Any]:
    """A small JSON object file (empty when it is missing, too large or not an object).

    Args:
        path: the file.

    Returns:
        Its content.
    """
    if not path.is_file() or path.stat().st_size > MAX_JSON_BYTES:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def hf_details(folder: Path) -> dict[str, Any]:
    """What the JSON files of a Hugging Face model folder say: kind of task, categories and input.

    Args:
        folder: the extracted folder (``config.json``, optionally ``preprocessor_config.json``).

    Returns:
        ``task_kind`` (empty when the architecture is not one ActiveLabel runs), ``label`` (the architecture),
        ``categories`` (``id2label`` in index order) and ``input`` (``size``, ``mean``, ``std`` when given).
    """
    config = _json_file(folder / "config.json")
    architecture = str((config.get("architectures") or [""])[0] or config.get("model_type") or "")
    kind = next((k for suffix, k in HF_KINDS.items() if architecture.endswith(suffix)), "")
    found_labels = config.get("id2label")
    labels: dict[str, Any] = found_labels if isinstance(found_labels, dict) else {}
    try:
        categories = [str(labels[k]) for k in sorted(labels, key=int)]
    except ValueError:
        categories = []
    processor = _json_file(folder / "preprocessor_config.json")
    size = processor.get("size")
    side = size.get("height") or size.get("shortest_edge") if isinstance(size, dict) else size
    found: dict[str, Any] = {}
    if isinstance(side, int) and MIN_SIZE <= side <= MAX_SIZE:
        found["size"] = side
    for key, name in (("mean", "image_mean"), ("std", "image_std")):
        values = processor.get(name)
        if isinstance(values, list) and len(values) == 3 and all(isinstance(v, int | float) for v in values):
            found[key] = [float(v) for v in values]
    return {"task_kind": kind, "label": architecture, "categories": categories, "input": found}


def stage_file(upload: Path, suffix: str, staging: Path) -> dict[str, Any]:
    """Turn a saved upload into the files of a model and what can be told about it without running it.

    Args:
        upload: the uploaded file (it is moved or extracted, then removed).
        suffix: its kind (:func:`format_suffix`).
        staging: an empty folder that receives the model's files.

    Returns:
        Card fields: ``format``, ``file`` and what was detected (``task_kind``, ``label``, ``categories``,
        ``input``).

    Raises:
        OwnModelError: an unsafe or damaged file.
    """
    name = FILES[suffix]
    if suffix == ".zip":
        try:
            extract_hf_zip(upload, staging / name)
        finally:
            upload.unlink(missing_ok=True)
        return {"format": "hf", "file": name, **hf_details(staging / name)}
    target = staging / name
    shutil.move(str(upload), target)
    if suffix == ".onnx":
        return {"format": "onnx", "file": name}
    if suffix == ".safetensors":
        safetensors_header(target)  # refused now when it is not one
        return {"format": "checkpoint", "file": name}
    data = _pickle_bytes(target)
    if not _scan(data):
        return {"format": "checkpoint", "file": name}
    kind = ultralytics_kind(data)
    return {"format": "ultralytics", "file": name, **({"task_kind": kind} if kind else {})}


def stage_upload(stream: BinaryIO, filename: str, staging: Path) -> dict[str, Any]:
    """Save an uploaded file in a staging folder and turn it into the files of a model.

    Args:
        stream: the uploaded data.
        filename: its name (its suffix tells the kind of file).
        staging: an empty folder; the model's files go to ``files/`` inside it.

    Returns:
        Card fields (see :func:`stage_file`).

    Raises:
        OwnModelError: a kind of file not accepted, too large, empty, damaged or unsafe.
    """
    suffix = format_suffix(filename)
    raw = staging / f"upload{suffix}"
    save_stream(stream, raw)
    files = staging / "files"
    files.mkdir()
    return stage_file(raw, suffix, files)


def check_hub_id(hub: str) -> str:
    """A Hugging Face Hub id (``organisation/name``).

    Args:
        hub: the id typed by the person.

    Returns:
        The id, without spaces around it.

    Raises:
        OwnModelError: ``own_model_hub_id`` when it is not of that form.
    """
    value = (hub or "").strip()
    if not HUB_ID.match(value):
        raise OwnModelError(
            "own_model_hub_id", "A Hugging Face model id looks like organisation/name.", hub=value[:100]
        )
    return value


def check_fits(fields: dict[str, Any], project_type: Task) -> None:
    """Refuse at once an upload whose files tell a kind of task the project can never keep.

    Only oriented boxes (OBB) are refused this way: they become four-point polygons, which only a segmentation
    project keeps (other kinds are shown on the card and checked when the model runs).

    Args:
        fields: what the files told (:func:`stage_file`).
        project_type: type of the project.

    Raises:
        OwnModelError: ``own_model_obb_project`` for an oriented-box model outside a segmentation project.
    """
    if fields.get("task_kind") == "obb" and KIND_TASK["obb"] is not project_type:
        raise OwnModelError(
            "own_model_obb_project",
            "This model gives oriented boxes (OBB): they are written as four-point polygons, which only a "
            "segmentation project keeps.",
        )


def kinds_for(project_type: Task, fmt: str) -> list[str]:
    """Kinds of task an own model of this format can have in a project of this type.

    Args:
        project_type: type of the project.
        fmt: format of the model.

    Returns:
        The kinds, in ``FORMAT_KINDS`` order.
    """
    return [k for k in FORMAT_KINDS.get(fmt, ()) if KIND_TASK.get(k) is project_type]


def architecture(model_id: str, kind: str) -> ModelSpec:
    """The catalogue architecture a checkpoint is of.

    Args:
        model_id: id in the catalogue.
        kind: the kind of task of the model.

    Returns:
        The catalogue entry.

    Raises:
        OwnModelError: ``own_model_architecture`` for an unknown id, another family or another kind of task.
    """
    spec = get_model(model_id)
    if spec is None or spec.family not in CHECKPOINT_FAMILIES or spec.task_kind != kind:
        raise OwnModelError(
            "own_model_architecture",
            "Choose an architecture of the catalogue (torchvision, timm or segmentation-models-pytorch) "
            "of this kind of task.",
            model=model_id,
        )
    return spec


def _text(value: Any) -> str:
    """A short free text.

    Args:
        value: what was sent.

    Returns:
        The text, stripped and cut to ``MAX_TEXT`` characters.
    """
    return str(value or "").strip()[:MAX_TEXT]


def _numbers(value: Any, positive: bool) -> list[float]:
    """Three per-channel numbers (mean or standard deviation).

    Args:
        value: what was sent.
        positive: whether every number must be above 0.

    Returns:
        The three numbers.

    Raises:
        OwnModelError: ``own_model_normalisation`` when they are not three finite numbers (positive ones).
    """
    ok = isinstance(value, list | tuple) and len(value) == 3
    numbers = [float(v) for v in value] if ok and all(isinstance(v, int | float) for v in value) else []
    if len(numbers) != 3 or any(n != n or abs(n) > 1e4 or (positive and n <= 0) for n in numbers):
        raise OwnModelError(
            "own_model_normalisation", "Mean and standard deviation take three numbers (std above 0)."
        )
    return numbers


def check_input(value: Any) -> dict[str, Any]:
    """The input settings: side of the square, mean, standard deviation and resize policy.

    Args:
        value: ``{"size", "mean", "std", "resize"}``; missing entries get the defaults (ImageNet
            normalisation, ``stretch``; no size: the one the file gives).

    Returns:
        The checked settings.

    Raises:
        OwnModelError: ``own_model_input_size``, ``own_model_normalisation`` or ``own_model_resize``.
    """
    value = value if isinstance(value, dict) else {}
    out: dict[str, Any] = {}
    size = value.get("size")
    if size not in (None, ""):
        if not isinstance(size, int) or isinstance(size, bool) or not MIN_SIZE <= size <= MAX_SIZE:
            raise OwnModelError(
                "own_model_input_size",
                f"The input side must be between {MIN_SIZE} and {MAX_SIZE} pixels.",
                min=MIN_SIZE,
                max=MAX_SIZE,
            )
        out["size"] = size
    out["mean"] = _numbers(value.get("mean", IMAGENET["mean"]), False)
    out["std"] = _numbers(value.get("std", IMAGENET["std"]), True)
    resize = str(value.get("resize") or "stretch")
    if resize not in RESIZES:
        raise OwnModelError("own_model_resize", "Unknown resize policy.", choices=list(RESIZES))
    out["resize"] = resize
    return out


def check_categories(value: Any) -> list[str]:
    """The model's categories, in the order of its outputs.

    Args:
        value: a list of names.

    Returns:
        The names, stripped.

    Raises:
        OwnModelError: ``own_model_categories`` for an empty, repeated or too long list.
    """
    names = [str(v).strip() for v in value] if isinstance(value, list) else []
    if not names or any(not n for n in names) or len(set(names)) != len(names) or len(names) > MAX_CATEGORIES:
        raise OwnModelError(
            "own_model_categories",
            "List the model's categories in the order of its outputs, each once.",
            most=MAX_CATEGORIES,
        )
    return [n[:200] for n in names]


def check_mapping(mapping: Any, categories: Iterable[str], project_classes: list[str]) -> dict[str, str]:
    """Category → project class, like a public model's (categories left out are ignored).

    Args:
        mapping: what was sent.
        categories: the model's categories.
        project_classes: the project's classes.

    Returns:
        The mapping without empty targets.

    Raises:
        OwnModelError: ``mapping_unknown_category`` or ``mapping_unknown_class``.
    """
    pairs = {str(k): str(v) for k, v in (mapping or {}).items() if v} if isinstance(mapping, dict) else {}
    unknown = sorted(set(pairs) - set(categories))
    if unknown:
        raise OwnModelError(
            "mapping_unknown_category",
            f"The model has no category named {', '.join(unknown)}.",
            categories=unknown,
        )
    missing = sorted(set(pairs.values()) - set(project_classes))
    if missing:
        raise OwnModelError(
            "mapping_unknown_class", f"The project has no class named {', '.join(missing)}.", classes=missing
        )
    return pairs


def check_settings(
    card: dict[str, Any], given: dict[str, Any], project_type: Task, project_classes: list[str]
) -> dict[str, Any]:
    """The card fields a person may set, checked against the format and the project.

    An empty ``task_kind``, ``model`` or ``categories`` (and a ``None`` ``num_keypoints`` or input) goes back
    to what the files told.

    Args:
        card: the card as it is (its ``format``, and ``detected``).
        given: the fields sent: ``label``, ``licence``, ``origin``, ``task_kind``, ``model`` (a checkpoint's
            architecture), ``categories``, ``input``, ``num_keypoints`` and ``mapping``; others are ignored.
        project_type: type of the project.
        project_classes: classes of the project.

    Returns:
        The checked fields (only those given), with ``classes`` (the mapped project classes) when the mapping
        or the categories were given.

    Raises:
        OwnModelError: a value that does not fit (see the ``check_*`` functions), ``own_model_kind`` for a
            kind of task the format or the project does not take, ``own_model_keypoints`` for a bad point
            count.
    """
    out: dict[str, Any] = {k: _text(given[k]) for k in ("label", "licence", "origin") if k in given}
    if "task_kind" in given:
        out["task_kind"] = str(given["task_kind"] or "")
        if out["task_kind"] and out["task_kind"] not in kinds_for(project_type, str(card.get("format"))):
            raise OwnModelError(
                "own_model_kind",
                "This kind of task does not fit the format or the project.",
                kind=out["task_kind"],
            )
    full = effective({**card, **out})
    if "model" in given and card.get("format") == "checkpoint":
        out["model"] = architecture(str(given["model"]), str(full["task_kind"])).id if given["model"] else ""
    if "categories" in given:
        out["categories"] = check_categories(given["categories"]) if given["categories"] else []
    if "input" in given:
        out["input"] = check_input(given["input"]) if given["input"] else {}
    if "num_keypoints" in given:
        points = given["num_keypoints"]
        if points is not None and (
            not isinstance(points, int) or isinstance(points, bool) or not 1 <= points <= 200
        ):
            raise OwnModelError("own_model_keypoints", "Points per object: between 1 and 200.")
        out["num_keypoints"] = points
    if "mapping" in given or "categories" in out:
        categories = effective({**card, **out})["categories"]
        kept = {
            k: v for k, v in (card.get("mapping") or {}).items() if k in categories
        }  # new list: old pairs
        mapping = check_mapping(given.get("mapping", kept), categories, project_classes)
        out["mapping"] = mapping
        out["classes"] = [c for c in project_classes if c in set(mapping.values())]
    return out


def run_digest(card: dict[str, Any]) -> str:
    """A digest of what makes the model run as it does (``RUN_FIELDS``): a check holds while it is the same.

    Args:
        card: the model's card.

    Returns:
        A short hex digest.
    """
    data = json.dumps({k: card.get(k) for k in RUN_FIELDS}, sort_keys=True, default=str)
    return hashlib.sha256(data.encode("utf-8")).hexdigest()[:16]


def missing_settings(card: dict[str, Any]) -> list[str]:
    """What must still be set before the model can run.

    Args:
        card: the model's card, as :func:`effective` gives it.

    Returns:
        Names among ``task_kind``, ``model`` (a checkpoint's architecture) and ``categories``.
    """
    out = []
    if not card.get("task_kind"):
        out.append("task_kind")
    if card.get("format") == "checkpoint" and not card.get("model"):
        out.append("model")
    if not card.get("categories"):
        out.append("categories")
    return out


def blocker(card: dict[str, Any]) -> str:
    """Why an own model cannot pre-annotate yet (empty when it can).

    Args:
        card: the model's card.

    Returns:
        ``settings`` (task, architecture or categories missing), ``check`` (no successful check of the current
        settings), ``mapping`` (no category mapped to a class) or ``licence`` (none declared); ``""`` when
        ready.
    """
    full = effective(card)
    if missing_settings(full):
        return "settings"
    check = card.get("check") or {}
    if check.get("status") != "done" or check.get("digest") != run_digest(full):
        return "check"
    if not card.get("mapping"):
        return "mapping"
    if not card.get("licence"):
        return "licence"
    return ""


def packages(card: dict[str, Any]) -> tuple[str, ...]:
    """Training-environment packages an own model needs.

    Args:
        card: the model's card, as :func:`effective` gives it.

    Returns:
        The packages of its format; a checkpoint: those of its architecture when it is known (torch and
        torchvision before), and ``safetensors`` for a ``.safetensors`` file.
    """
    fmt = str(card.get("format"))
    if fmt != "checkpoint":
        return PACKAGES[fmt]
    spec = get_model(str(card.get("model") or ""))
    base = (
        spec.packages if spec is not None and spec.family in CHECKPOINT_FAMILIES else ("torch", "torchvision")
    )
    extra = ("safetensors",) if str(card.get("file") or "").endswith(".safetensors") else ()
    return (*base, *extra)


def new_card(fields: dict[str, Any], given: dict[str, Any], kinds: list[str] | None = None) -> dict[str, Any]:
    """The card of an own model just added (before the folder and the number are given).

    What the files tell is kept apart, in ``detected``; the fields the person sets (``task_kind``, ``model``,
    ``categories``, ``input``, ``num_keypoints``) start empty and win over it (:func:`effective`).

    Args:
        fields: what the file told (:func:`stage_file`) or ``{"format": "hf", "hub": id}``.
        given: what the person sent: ``label``, ``licence``, ``origin``, ``note``, ``original_name``.
        kinds: the kinds of task the model may have in its project (:func:`kinds_for`): when there is only
            one, it is the detected kind unless the files said another.

    Returns:
        The card fields: no mapping yet, check ``pending``.
    """
    fmt = fields["format"]
    detected = {k: fields[k] for k in ("task_kind", "categories", "input") if fields.get(k)}
    if kinds and len(kinds) == 1 and not detected.get("task_kind"):
        detected["task_kind"] = kinds[0]
    label = _text(given.get("label")) or _text(
        fields.get("label") or fields.get("hub") or given.get("original_name")
    )
    return {
        "source": "own",
        "format": fmt,
        "file": fields.get("file"),
        "hub": fields.get("hub"),
        "original_name": _text(given.get("original_name")),
        "label": label or fmt,
        "model": "",
        "task_kind": "",
        "categories": [],
        "input": {},
        "num_keypoints": None,
        "detected": detected,
        "mapping": {},
        "classes": [],
        "licence": _text(given.get("licence")),
        "origin": _text(given.get("origin")),
        "note": _text(given.get("note")),
        "check": {"status": "pending"},
        "run": None,
        "metric": "",
        "value": None,
        "exports": {},
    }


def input_defaults(fmt: str) -> dict[str, Any]:
    """How a format prepares images when neither the person nor the file says otherwise.

    Args:
        fmt: format of the model.

    Returns:
        ``mean``, ``std`` and ``resize``: values 0..1 and letterbox for Ultralytics, ImageNet normalisation
        and stretch for the others.
    """
    if fmt == "ultralytics":
        return {**NO_NORMALISATION, "resize": "letterbox"}
    return {**IMAGENET, "resize": "stretch"}


def effective(card: dict[str, Any]) -> dict[str, Any]:
    """The card with what the person left empty filled from what the files told (``detected``).

    Args:
        card: the model's card.

    Returns:
        A copy whose ``task_kind``, ``model``, ``categories``, ``num_keypoints`` and ``input`` are the
        person's when set, else the detected ones (the input: format defaults, then detected values, then the
        person's).
    """
    found = card.get("detected") or {}
    out = dict(card)
    for key in ("task_kind", "model", "categories", "num_keypoints"):
        out[key] = (
            card.get(key)
            or found.get(key)
            or ([] if key == "categories" else None if key == "num_keypoints" else "")
        )
    out["input"] = {
        **input_defaults(str(card.get("format"))),
        **(found.get("input") or {}),
        **(card.get("input") or {}),
    }
    return out


def detected_fields(card: dict[str, Any], found: dict[str, Any]) -> dict[str, Any]:
    """What a check run read in the files, kept as ``detected`` (values that do not fit are dropped).

    Args:
        card: the model's card (its format and what was detected before).
        found: the worker's ``inspected`` findings (``task_kind``, ``categories``, ``model``, ``input``,
            ``num_keypoints``, ``outputs``, ``label``).

    Returns:
        The new ``detected``: the previous one updated with the findings that are valid.
    """
    out = dict(card.get("detected") or {})
    fmt = str(card.get("format"))
    if found.get("task_kind") in FORMAT_KINDS.get(fmt, ()):
        out["task_kind"] = found["task_kind"]
    try:
        out["categories"] = check_categories(found.get("categories"))
    except OwnModelError:
        pass  # none, or not a usable list: the person lists them
    model = get_model(str(found.get("model") or ""))
    if fmt == "checkpoint" and model is not None and model.family in CHECKPOINT_FAMILIES:
        out["model"] = model.id
    reported = found.get("input")
    given: dict[str, Any] = reported if isinstance(reported, dict) else {}
    try:
        checked = {k: v for k, v in check_input(given).items() if k in given}
    except OwnModelError:
        checked = {}  # values that do not fit: the person sets them
    if checked:
        out["input"] = checked
    for key in ("num_keypoints", "outputs"):
        if isinstance(found.get(key), int) and found[key] > 0:
            out[key] = found[key]
    if found.get("label"):
        out["label"] = _text(found["label"])
    return out
