"""Resume a stopped pre-annotation run with the same number, on the images it did not reach (#3560).

A run canceled, or stopped by a failure or by the app closing, already wrote the suggestions of the chunks
it finished (:mod:`activelabel.preannotate.chunks`) and marked those images
(:mod:`activelabel.preannotate.marks`).
:func:`requeue` puts the same run back in the queue: the marks skip the images it already looked at, and the
counts it had go on adding up (:func:`earlier_counts`), so the run ends with the totals of the whole choice.
The counts start from those kept with the marks of the last chunk when they are further on than the run's
record: a crash between a chunk and the record loses no count (#4523). A chunk whose labels were written and
whose marks were not is marked first (:func:`settle`), so its count is not lost either, and a restart decides
whether to continue a run from the counts once caught up (#4554).
"""

from __future__ import annotations

from functools import partial
from typing import Any

from activelabel.core.constants import CANCELLED, FAILED, QUEUED
from activelabel.core.errors import ConflictError
from activelabel.core.storage import now
from activelabel.labels.model import Label, load_annotations_readonly
from activelabel.preannotate import marks
from activelabel.preannotate.run import PreannotationStore

#: The statuses a run can be continued from.
STOPPED = (CANCELLED, FAILED)
#: Counts that describe the whole run, not a sum over its chunks: never carried into the next attempt.
NOT_SUMMED = ("max_detections", "unreadable", "removed_classes")


def written(run: dict[str, Any]) -> int:
    """How many images of a run were written and marked (with a suggestion, with nothing, or left as is).

    Args:
        run: a stored run.

    Returns:
        The images its chunks wrote so far.
    """
    counts = run.get("counts") or {}
    return sum(int(counts.get(key) or 0) for key in ("images", "empty", "skipped"))


def left(run: dict[str, Any]) -> int | None:
    """How many images a stopped run still has to look at.

    Args:
        run: a stored run.

    Returns:
        The images of its choice it did not write yet; ``None`` for a run that is not stopped.
    """
    if run.get("status") not in STOPPED:
        return None
    return max(int(run.get("total") or 0) - written(run), 0)


def earlier_counts(run: dict[str, Any]) -> dict[str, int]:
    """The counts a continued run starts from: what its earlier attempts wrote.

    Args:
        run: the stored run, as it is when it starts again.

    Returns:
        The summed counts of its chunks (empty for a run that never wrote one).
    """
    counts = run.get("counts") or {}
    return {k: int(v) for k, v in counts.items() if k not in NOT_SUMMED and isinstance(v, int)}


def caught_up(run: dict[str, Any], marked: dict[str, int] | None) -> dict[str, Any] | None:
    """The counts of a run once those kept with the marks of its last chunk are taken in.

    Args:
        run: the stored run.
        marked: the counts kept with the marks (:func:`activelabel.preannotate.marks.run_counts`).

    Returns:
        The run's counts with the marked ones over them, or None when the record is already as far on.
    """
    if marked is None or written({"counts": marked}) <= written(run):
        return None
    return {**(run.get("counts") or {}), **marked}


def _labels(runs: PreannotationStore) -> dict[str, list[Label]]:
    """The labels of the project of some runs, as they are now.

    Args:
        runs: the pre-annotation runs of the project.

    Returns:
        Image id -> its labels (empty for a project without annotations).
    """
    annotations = load_annotations_readonly(runs.file.parent)
    return annotations.images if annotations is not None else {}


def settle(runs: PreannotationStore, number: int) -> dict[str, Any]:
    """Bring a stopped run's record up to what it wrote: its last chunk marked, its counts caught up.

    Args:
        runs: the pre-annotation runs of the project.
        number: number of the run.

    Returns:
        The run, with the counts of the chunks it wrote (:func:`activelabel.preannotate.marks.settle` and
        :func:`caught_up`).

    Raises:
        RunNotFound: unknown run.
    """
    project_dir = runs.file.parent
    marks.settle(project_dir, number, partial(_labels, runs))
    run = runs.get(number)
    counts = caught_up(run, marks.run_counts(project_dir, number))
    return run if counts is None else runs.update(number, counts=counts)


def ensure_resumable(run: dict[str, Any]) -> None:
    """Refuse a run that is not stopped.

    Args:
        run: the stored run.

    Raises:
        ConflictError: ``preannotation_not_resumable`` for a run that is not canceled or failed.
    """
    if run["status"] not in STOPPED:
        raise ConflictError(
            "preannotation_not_resumable", "Only a canceled or interrupted pre-annotation can be continued."
        )


def requeue(runs: PreannotationStore, number: int, auto: bool = False) -> dict[str, Any]:
    """Mark a stopped run as waiting again; the caller queues it.

    Args:
        runs: the pre-annotation runs of the project.
        number: number of the run.
        auto: whether a restart of the server resumed it by itself (#3436), said in its ``resumes``.

    Returns:
        The run, queued, with ``resumes`` (``{at, from}``: the time and the images already written) and its
        counts caught up with the marks (:func:`settle`).

    Raises:
        RunNotFound: unknown run.
        ConflictError: ``preannotation_not_resumable`` for a run that is not canceled or failed.
    """
    ensure_resumable(runs.get(number))
    run = settle(runs, number)
    entry: dict[str, Any] = {"at": now(), "from": written(run), **({"auto": True} if auto else {})}
    resumes = [*(run.get("resumes") or []), entry]
    return runs.update(
        number,
        status=QUEUED,
        resumes=resumes,
        paused=False,
        error="",
        error_code="",
        error_params={},
        finished=None,
        phase="",
    )
