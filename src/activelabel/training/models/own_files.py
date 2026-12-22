"""The files of an own model (#728): an upload is kept, checked and read, never unpickled nor run.

An uploaded file is untrusted. The app process never unpickles it and never runs code from it: it reads bytes
(a ``.pt`` is told apart, and an Ultralytics network's kind of task told, by searching its pickle for
Ultralytics module and class names), JSON (``config.json``, the header of a ``.safetensors`` file) and the
listing of a zip, whose entries are checked before anything is written (no absolute path, no ``..``, no link,
only JSON, text and ``.safetensors`` files, limited count and size). The training environment opens the
weights with ``torch.load(weights_only=True)`` (Ultralytics: only classes of ``ultralytics`` and ``torch.nn``
are allowed), safetensors, onnxruntime, or ``transformers`` with ``use_safetensors=True`` and no remote code
(see ``workers/own_model.py``). The cards and settings of own models are in
:mod:`activelabel.training.models.own_models`.
"""

from __future__ import annotations

import json
import re
import shutil
import stat
import struct
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, BinaryIO

from activelabel.core.safe_paths import normalise_relative
from activelabel.training.models.own_models import HF_KINDS, MAX_SIZE, MIN_SIZE, OwnModelError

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
CHUNK = 1024 * 1024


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
    plain = normalise_relative(name)
    if plain is None or stat.S_ISLNK(info.external_attr >> 16):
        raise OwnModelError("own_model_zip_unsafe", "The zip has an unsafe path.", name=name)
    path = PurePosixPath(plain)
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
