"""Pretrained weights a job downloaded, measured and deleted when the job ends (docs/TRAINING.md, #643).

Every training run, pre-annotation and export works in its own temporary folder under
``<workspace>/training/tmp``, and the worker's download caches point inside it (``TORCH_HOME``,
``HF_HOME`` for timm and Hugging Face, ``XDG_CACHE_HOME``, ``YOLO_CONFIG_DIR`` and the working folder,
where Ultralytics saves its weights: see ``processes.download_env``). So whatever was downloaded goes away
with the folder, whatever the outcome; the trained weights (``best.pt``, ``last.pt``) are written to the
run's own folder, never to the temporary one, and caches outside ActiveLabel are never touched.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

#: File endings of model weights (PyTorch, safetensors, Hugging Face binaries, checkpoints).
WEIGHT_SUFFIXES = (".pt", ".pth", ".safetensors", ".bin", ".ckpt")

#: Readable names of the one-letter cache folders of ``processes.download_env`` (#991).
CACHE_NAMES = {"t": "torch", "h": "huggingface"}


def readable_name(relative: Path) -> str:
    """The name of a downloaded file as recorded on the job, with the cache folder spelled out.

    Args:
        relative: path of the file relative to the job's temporary folder.

    Returns:
        The path with ``/``, its first folder renamed by :data:`CACHE_NAMES` (``t/hub/x.pth`` reads
        ``torch/hub/x.pth``).
    """
    parts = list(relative.parts)
    if len(parts) > 1:
        parts[0] = CACHE_NAMES.get(parts[0], parts[0])
    return "/".join(parts)


def downloaded(tmp: Path) -> list[dict[str, Any]]:
    """The weight files inside a job's temporary folder.

    Args:
        tmp: the temporary folder of the job.

    Returns:
        ``{name, bytes}`` per file (``name`` relative to ``tmp``, with ``/`` and the cache folder spelled out:
        :func:`readable_name`), sorted by name; empty when the folder does not exist.
    """
    if not tmp.is_dir():
        return []
    files = []
    for path in tmp.rglob("*"):
        try:
            if path.suffix.lower() in WEIGHT_SUFFIXES and path.is_file():
                files.append({"name": readable_name(path.relative_to(tmp)), "bytes": path.stat().st_size})
        except OSError:
            continue  # removed meanwhile or unreadable: not counted
    return sorted(files, key=lambda f: str(f["name"]))


def clean(tmp: Path, remove: Callable[[Path], None], cached: Sequence[dict[str, Any]] = ()) -> dict[str, Any]:
    """Measure the downloaded weights of a job, then delete its temporary folder.

    Args:
        tmp: the temporary folder of the job.
        remove: deletes a folder tree (``environment.remove_tree``: it logs instead of raising).
        cached: the ``{name, bytes}`` of the weights the job put in the weights cache (#891), which survive it
            but were still downloaded by this job (empty with the cache off, and for a job that found
            everything it needed in the cache).

    Returns:
        ``{files, bytes, deleted}``: the weight files found, their total size and whether the temporary
        folder is gone (a file of the weights cache is marked ``kept``: it was not deleted, #1828).
    """
    kept = [{**f, "kept": True} for f in cached]
    files = sorted([*downloaded(tmp), *kept], key=lambda f: str(f["name"]))
    remove(tmp)
    return {"files": files, "bytes": sum(int(f["bytes"]) for f in files), "deleted": not tmp.exists()}
