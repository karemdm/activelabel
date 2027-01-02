"""The checkpoints and the resume state of the Ultralytics worker, whole or not at all (#4522).

An epoch leaves three files in the run's folder: ``last.pt`` (Ultralytics' checkpoint), ``best.pt`` (a copy of
it at the best epoch) and ``yolo_state.json`` (the epoch, the best one and the run's ``digest``). They must
always tell the same epoch, even when the worker is killed between two of them. So each epoch:

1. copies the checkpoint next to its files under a name that carries the epoch (``last.pt.<N>.part``, and
   ``best.pt.<N>.part`` when the epoch is the best);
2. writes the state next to its file and puts it in place (``os.replace``): this is the moment the epoch
   counts. A worker whose server is gone stops just before it (the server could not record the epoch);
3. puts the two copies in place.

A worker killed before step 2 leaves the previous epoch whole (the copies are removed when it resumes); one
killed after it leaves copies that the resumed worker puts in place (:func:`settle`) before reading anything.
The same ``.part`` and ``os.replace`` as the checkpoints of the other workers (``common.save_checkpoint``) and
of the Continuous Learning app (``ml/workers/_checkpoint.py``).
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

try:
    from activelabel.training.workers import parent_watch
    from activelabel.training.workers.coded_failure import CodedFailure
except ImportError:  # run as a script in the training environment (no ActiveLabel): the sibling files
    import parent_watch  # type: ignore[no-redef]
    from coded_failure import CodedFailure  # type: ignore[no-redef]

STATE_FILE = "yolo_state.json"
PART = ".part"
#: The checkpoints an epoch writes, by name.
WEIGHTS = ("last.pt", "best.pt")


def part_of(out: Path, name: str, epoch: int) -> Path:
    """The copy of a checkpoint written for an epoch, before the epoch counts.

    Args:
        out: the run's output folder.
        name: ``last.pt`` or ``best.pt``.
        epoch: the epoch of the copy, from 1.

    Returns:
        ``out/<name>.<epoch>.part``.
    """
    return out / f"{name}.{epoch}{PART}"


def settle(out: Path, state: dict[str, Any]) -> None:
    """Put in place the copies of the epoch the state counts; remove those of an epoch that never counted.

    Args:
        out: the run's output folder.
        state: the content of ``yolo_state.json``.
    """
    epochs = {"last.pt": state.get("epoch"), "best.pt": (state.get("best") or {}).get("epoch")}
    for name in WEIGHTS:
        kept = part_of(out, name, int(epochs[name] or 0))
        if epochs[name] and kept.exists():
            os.replace(kept, out / name)
        for stale in out.glob(f"{name}.*{PART}"):
            stale.unlink(missing_ok=True)
    (out / (STATE_FILE + PART)).unlink(missing_ok=True)


def read_state(out: Path) -> dict[str, Any]:
    """The state a resumed training needs, its checkpoints put in place first (:func:`settle`).

    Args:
        out: the run's output folder.

    Returns:
        ``epoch``, ``digest`` and ``best`` (``{"epoch", "scores"}`` or empty); empty without a state file.

    Raises:
        CodedFailure: the state file cannot be read (``resume_state_unreadable``).
    """
    path = out / STATE_FILE
    if not path.exists():
        return {}
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        state = None
    if not isinstance(state, dict):
        raise CodedFailure(
            "The saved state of this run cannot be read: start a new run.", "resume_state_unreadable"
        )
    settle(out, state)
    return state


def commit_epoch(out: Path, state: dict[str, Any]) -> None:
    """Make the epoch count: write its state in place, then its checkpoints (:func:`stage_epoch` copied them).

    Args:
        out: the run's output folder.
        state: ``epoch``, ``digest`` and ``best`` after this epoch.
    """
    path = out / STATE_FILE
    part = path.with_name(path.name + PART)
    part.write_text(json.dumps(state), encoding="utf-8")
    parent_watch.stop_if_orphan()
    os.replace(part, path)
    settle(out, state)


def stage_epoch(out: Path, checkpoint: Path, epoch: int, best: bool) -> None:
    """Copy an epoch's checkpoint next to ``last.pt`` (and ``best.pt``), not yet in place.

    Args:
        out: the run's output folder.
        checkpoint: Ultralytics' ``last.pt`` of the epoch.
        epoch: the epoch, from 1.
        best: whether the epoch is the best so far.
    """
    shutil.copy2(checkpoint, part_of(out, "last.pt", epoch))
    if best:
        shutil.copy2(checkpoint, part_of(out, "best.pt", epoch))
