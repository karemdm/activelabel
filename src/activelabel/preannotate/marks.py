"""Which images a model already looked at with some settings, so a run started again goes on where it stopped.

Kept in ``<project>/preannotations/marks.json``: for each image the signature of the last run that predicted
it (model, settings, classes, prompts) and whether it found anything::

    {"<image id>": ["<signature>", true]}

A run skips an image while the same signature stands on it and the labels still say what the model found: a
suggestion waiting for review when it found something, nothing when it did not. A rejected suggestion or a
restored backup changes the labels, so the image is predicted again (#1810). A run of another model or other
settings replaces the mark.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import read_json, write_json
from activelabel.labels.model import Label, has_pending

FILE = "preannotations/marks.json"
_lock = folder_lock_registry()


def signature(
    model: int, options: dict[str, Any], classes: list[str] | None, prompts: dict[str, Any] | None
) -> str:
    """What makes two runs give the same predictions on an image.

    Args:
        model: number of the model.
        options: the resolved settings of the run.
        classes: the classes chosen for the run (``None``: all).
        prompts: the texts of an open-vocabulary model (``None`` for the others).

    Returns:
        A short hash of the four.
    """
    text = json.dumps([model, options, None if classes is None else sorted(classes), prompts], sort_keys=True)
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]  # noqa: S324 - a cache key, not security


def _read(project_dir: Path) -> dict[str, list[Any]]:
    """The marks of a project.

    Args:
        project_dir: folder of the project.

    Returns:
        Image id -> ``[signature, found]`` (empty when none was kept yet).
    """
    data = read_json(project_dir / FILE, {})
    return data if isinstance(data, dict) else {}


def record(project_dir: Path, sig: str, predictions: dict[str, list[Label]]) -> None:
    """Remember that a run with this signature predicted these images.

    Args:
        project_dir: folder of the project.
        sig: the signature of the run (:func:`signature`).
        predictions: image id -> the labels the model made for it.
    """
    if not predictions:
        return
    target = project_dir / FILE
    with _lock(project_dir):
        marks = _read(project_dir)
        for image_id, labels in predictions.items():
            marks[image_id] = [sig, bool(labels)]
        target.parent.mkdir(parents=True, exist_ok=True)
        write_json(target, marks, indent=None)


def remaining(
    project_dir: Path, image_ids: Iterable[str], sig: str, images: dict[str, list[Label]]
) -> list[str]:
    """The images a run still has to predict: those this signature did not already settle.

    Args:
        project_dir: folder of the project.
        image_ids: the images the scope picked.
        sig: the signature of the run (:func:`signature`).
        images: image id -> its labels now (the annotations of the project).

    Returns:
        ``image_ids`` without the images marked by ``sig`` whose labels still show the result.
    """
    marks = _read(project_dir)
    out = []
    for image_id in image_ids:
        mark = marks.get(image_id)
        waiting = has_pending(images.get(image_id, []))  # a suggestion waits for review
        if mark and mark[0] == sig and bool(mark[1]) == waiting:
            continue
        out.append(image_id)
    return out
