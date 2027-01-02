"""Which images a model already looked at with some settings, so a run started again goes on where it stopped.

Kept in ``<project>/preannotations/marks.json``: for each image the signature of the last run that predicted
it (model, settings, classes, prompts) and whether it found anything::

    {"<image id>": ["<signature>", true]}

A run skips an image while the same signature stands on it and the labels still say what the model found: a
suggestion waiting for review when it found something, nothing when it did not. A rejected suggestion or a
restored backup changes the labels, so the image is predicted again (#1810). A run of another model or other
settings replaces the mark. The mark says what the write left on the image, after the class, chosen-class and
shape filters: an image whose labels were all filtered out is marked as "found nothing" and is not predicted
again on every continued run (#4523).

The counts of a pre-annotation run, up to its last chunk, are kept in the same file under :data:`RUNS`, in the
same write as the marks of that chunk: a run stopped by a crash right after a chunk continues from counts that
match the images it will skip (#4523). Image ids are hexadecimal, so the key never names an image.

A chunk is kept in two writes, the labels (``annotations.json``) and then its marks. Right before the labels,
:func:`begin` keeps the chunk under :data:`PENDING`: its marks, the run's counts with it, and a fingerprint of
the labels of each of its images as the write leaves them. A run stopped between the two writes is settled
when it is continued or the app starts again (:func:`settle`): when the labels of every image of the chunk
match their fingerprint, the chunk was written, and its marks and counts are kept; otherwise it never was, and
its images are predicted again. A run of the ``unlabeled`` scope whose chunk was written and not marked so
ends with the count of that chunk, though its images, now with suggestions, are out of its scope (#4554).
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path
from typing import Any

from activelabel.core.locks import folder_lock_registry
from activelabel.core.storage import read_json_object, write_json
from activelabel.labels.model import Label, has_pending

FILE = "preannotations/marks.json"
RUNS = "#runs"  # run number -> its counts up to the last chunk marked (never an image id)
PENDING = "#pending"  # run number -> the chunk whose labels are being written (never an image id)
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


def fingerprint(labels: list[Label] | None) -> str:
    """What the labels of an image are, to tell whether a write left them so.

    Args:
        labels: the labels of the image, or None when it is not in the annotations.

    Returns:
        A short hash of the labels (an empty string for an image not in the annotations).
    """
    if labels is None:
        return ""
    text = json.dumps([lb.as_dict() for lb in labels], sort_keys=True)
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]  # noqa: S324 - a comparison, not security


def _read(project_dir: Path) -> dict[str, Any]:
    """The marks of a project.

    Args:
        project_dir: folder of the project.

    Returns:
        Image id -> ``[signature, found]``, and the counts of the runs under :data:`RUNS` (empty when none
        was kept yet).
    """
    return read_json_object(project_dir / FILE)


def record(
    project_dir: Path,
    sig: str,
    found: Mapping[str, Any],
    run: int | None = None,
    counts: dict[str, int] | None = None,
) -> None:
    """Remember that a run with this signature predicted these images, with the run's counts, in one write.

    Args:
        project_dir: folder of the project.
        sig: the signature of the run (:func:`signature`).
        found: image id -> whether a suggestion of the model waits on it after the write (any truthy value,
            such as the labels that were written, counts as found).
        run: number of the pre-annotation run, to keep its ``counts`` with the marks (``None``: no counts).
        counts: the summed counts of the run up to and including these images.
    """
    if not found:
        return
    target = project_dir / FILE
    with _lock(project_dir):
        marks = _read(project_dir)
        for image_id, waiting in found.items():
            marks[image_id] = [sig, bool(waiting)]
        if run is not None and counts is not None:
            kept = marks.get(RUNS)
            runs: dict[str, Any] = kept if isinstance(kept, dict) else {}
            marks[RUNS] = {**runs, str(run): dict(counts)}
        if run is not None:
            _drop(marks, PENDING, run)
        target.parent.mkdir(parents=True, exist_ok=True)
        write_json(target, marks, indent=None)


def _drop(marks: dict[str, Any], key: str, run: int) -> bool:
    """Remove the entry of a run under ``key`` (:data:`RUNS` or :data:`PENDING`), and the key once empty.

    Args:
        marks: the marks of the project, changed in place.
        key: the part of the marks.
        run: number of the pre-annotation run.

    Returns:
        True when there was an entry to remove.
    """
    entries = marks.get(key)
    if not isinstance(entries, dict) or str(run) not in entries:
        return False
    entries.pop(str(run))
    if not entries:
        marks.pop(key)
    return True


def begin(
    project_dir: Path,
    sig: str,
    found: Mapping[str, bool],
    run: int,
    counts: dict[str, int],
    labels: Mapping[str, list[Label] | None],
) -> None:
    """Keep a chunk whose labels are about to be written, so a stop before its marks loses nothing (#4554).

    Args:
        project_dir: folder of the project.
        sig: the signature of the run (:func:`signature`).
        found: image id -> whether a suggestion of the model waits on it after the write.
        run: number of the pre-annotation run.
        counts: the summed counts of the run up to and including this chunk.
        labels: image id -> its labels as the write leaves them (None: not in the annotations).
    """
    if not found:
        return
    target = project_dir / FILE
    with _lock(project_dir):
        marks = _read(project_dir)
        kept = marks.get(PENDING)
        pending: dict[str, Any] = kept if isinstance(kept, dict) else {}
        chunk = {
            "sig": sig,
            "found": {i: bool(v) for i, v in found.items()},
            "counts": dict(counts),
            "labels": {i: fingerprint(labels.get(i)) for i in found},
        }
        marks[PENDING] = {**pending, str(run): chunk}
        target.parent.mkdir(parents=True, exist_ok=True)
        write_json(target, marks, indent=None)


def pending_chunk(project_dir: Path, run: int) -> dict[str, Any] | None:
    """The chunk of a run that was kept by :func:`begin` and not yet marked.

    Args:
        project_dir: folder of the project.
        run: number of the pre-annotation run.

    Returns:
        ``{sig, found, counts, labels}``, or None when the run has none.
    """
    pending = _read(project_dir).get(PENDING)
    chunk = pending.get(str(run)) if isinstance(pending, dict) else None
    return chunk if isinstance(chunk, dict) else None


def settle(project_dir: Path, run: int, images: Callable[[], dict[str, list[Label]]]) -> bool:
    """Finish the chunk a run left between its labels and its marks: mark it when its labels were written.

    Args:
        project_dir: folder of the project.
        run: number of the pre-annotation run.
        images: gives image id -> its labels now (the annotations of the project), read only when the run
            left a chunk.

    Returns:
        True when the chunk was written and is now marked, with its counts; False when the run left none, or
        its labels were never written (its images are then predicted again).
    """
    chunk = pending_chunk(project_dir, run)
    if chunk is None:
        return False
    now_labels = images()
    fingerprints = chunk.get("labels") or {}
    written = all(fingerprint(now_labels.get(i)) == fp for i, fp in fingerprints.items())
    if written:
        record(project_dir, str(chunk.get("sig")), chunk.get("found") or {}, run, chunk.get("counts") or {})
        return True
    target = project_dir / FILE
    with _lock(project_dir):
        marks = _read(project_dir)
        if _drop(marks, PENDING, run):
            write_json(target, marks, indent=None)
    return False


def run_counts(project_dir: Path, run: int) -> dict[str, int] | None:
    """The counts a run kept with the marks of its last chunk.

    Args:
        project_dir: folder of the project.
        run: number of the pre-annotation run.

    Returns:
        The counts, or None when the run kept none (a run made before they were kept, or one that ended).
    """
    runs = _read(project_dir).get(RUNS)
    counts = runs.get(str(run)) if isinstance(runs, dict) else None
    return dict(counts) if isinstance(counts, dict) else None


def forget_run(project_dir: Path, run: int) -> None:
    """Drop the counts and the unmarked chunk of a run that ended: its record holds them from now on.

    Args:
        project_dir: folder of the project.
        run: number of the pre-annotation run.
    """
    target = project_dir / FILE
    with _lock(project_dir):
        marks = _read(project_dir)
        dropped = _drop(marks, RUNS, run)
        if _drop(marks, PENDING, run) or dropped:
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
        if isinstance(mark, list) and mark[0] == sig and bool(mark[1]) == waiting:
            continue
        out.append(image_id)
    return out
