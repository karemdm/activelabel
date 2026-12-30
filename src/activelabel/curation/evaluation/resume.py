"""What an evaluation already predicted, kept so one cut short goes on with the images left (#3437).

The labels the worker predicts for each image are written into parts (:mod:`activelabel.jobs.done_parts`)
at least every :data:`~activelabel.jobs.done_parts.PART_SECONDS` and when the evaluation is canceled. An
evaluation started again with the same model and settings (a Retomar, or a restart of the app) gives the
worker only the images no part holds; the metrics are counted from every image in the order of the part, as
an evaluation never cut does (:meth:`Events.replay`), so they come out the same.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, FAILED
from activelabel.curation.evaluation import semantic
from activelabel.jobs import done_parts
from activelabel.jobs.jobs import Progress
from activelabel.labels.model import Label
from activelabel.preannotate import run as preannotate

FOLDER = "evaluation_parts"
INTERRUPTED = "interrupted"  # error of an evaluation the queue lost (a stop of the app, see ``ToolJob``)
PROGRESS_EVERY = 1.0  # seconds between writes of the progress to the state file


def parts_dir(project_dir: Path, model: int) -> Path:
    """Folder of the predictions an evaluation of a model already made.

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.

    Returns:
        The folder.
    """
    return project_dir / FOLDER / f"m{model}"


def resumable(entry: dict[str, Any]) -> bool:
    """Whether an evaluation can go on with the images it did not reach: canceled, or cut by a stop.

    Args:
        entry: The model's entry in ``evaluations.json``.

    Returns:
        True for such an evaluation.
    """
    status = entry.get("status")
    return status == CANCELLED or (status == FAILED and entry.get("error") == INTERRUPTED)


def left(project_dir: Path, model: int, entry: dict[str, Any]) -> int:
    """How many images a stopped evaluation has not predicted yet.

    Args:
        project_dir: Folder of the project.
        model: Number of the saved model.
        entry: The model's entry (``images``, and ``signature`` once its predictions started).

    Returns:
        The images left; 0 for an evaluation that cannot go on or that kept nothing.
    """
    sig = entry.get("signature")
    if not resumable(entry) or not isinstance(sig, str):
        return 0
    kept = done_parts.count(parts_dir(project_dir, model), sig)
    return max(int(entry.get("images") or 0) - kept, 0) if kept else 0


class Events:
    """Takes the worker's events: the labels predicted per image, unreadable images and the progress.

    The labels of each image are kept as the worker sent them, those of an earlier attempt included, and
    written into the parts of the evaluation at least every :data:`~activelabel.jobs.done_parts.PART_SECONDS`.
    """

    def __init__(self, patch: Callable[..., Any], progress: Progress, folder: Path, sig: str) -> None:
        """Start collecting, from what the parts of the evaluation already hold.

        Args:
            patch: Changes fields of the model's entry (``done``, ``total``).
            progress: Progress handle of the job.
            folder: The folder of the parts (:func:`parts_dir`).
            sig: The signature of the evaluation (:func:`activelabel.jobs.done_parts.signature`).
        """
        self.labels, self.unreadable = done_parts.kept(folder, sig)
        self.kept = len(set(self.labels) | self.unreadable)
        self.seen = False  # an event of the worker came
        self._fresh: dict[str, Any] = {}
        self._fresh_unreadable: list[str] = []
        self._patch, self._progress, self._folder, self._sig = patch, progress, folder, sig
        self._last = 0.0
        self._saved_at = time.monotonic()

    def left(self, items: list[dict[str, str]]) -> list[dict[str, str]]:
        """The images no attempt settled yet.

        Args:
            items: The images of the evaluation (``id``, ``path``), in the order of the part.

        Returns:
            Those left, in the same order.
        """
        return [item for item in items if item["id"] not in self.labels and item["id"] not in self.unreadable]

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the worker (``prediction``, ``skipped`` or ``progress``; others are ignored).

        Args:
            event: A JSON event of the worker.
        """
        self.seen = True
        kind = event.get("event")
        if kind == "prediction":
            image_id = str(event["id"])
            self._fresh[image_id] = self.labels[image_id] = event.get("labels") or []
        elif kind == "skipped":
            self.unreadable.add(str(event.get("id")))
            self._fresh_unreadable.append(str(event.get("id")))
        elif kind == "progress" and time.monotonic() - self._last >= PROGRESS_EVERY:
            self._last = time.monotonic()
            done = self.kept + int(event.get("step") or 0)
            total = self.kept + int(event.get("steps") or 0)
            self._patch(done=done, total=total)
            self._progress.update(done=done, total=total)
        if time.monotonic() - self._saved_at >= done_parts.PART_SECONDS:
            self.save()

    def save(self) -> None:
        """Write the labels not kept yet into a part of the evaluation."""
        done_parts.save(self._folder, self._sig, self._fresh, self._fresh_unreadable)
        self._fresh, self._fresh_unreadable = {}, []
        self._saved_at = time.monotonic()

    def replay(
        self, items: list[dict[str, str]], pixels: semantic.PixelScores | None
    ) -> tuple[dict[str, list[Label]], list[str]]:
        """The predictions of every image, in the order of the part, as an evaluation never cut gets them.

        Args:
            items: The images of the evaluation, in the order of the part.
            pixels: For a semantic segmentation model, where the pixels of each image are counted (#1760).

        Returns:
            ``(predictions by image id, ids of the unreadable images)``.
        """
        predictions: dict[str, list[Label]] = {}
        unreadable: list[str] = []
        for item in items:
            image_id = item["id"]
            if image_id in self.labels:
                if pixels is not None:
                    pixels.add(image_id, self.labels[image_id])
                predictions[image_id] = preannotate.mask_labels(self.labels[image_id])
            elif image_id in self.unreadable:
                unreadable.append(image_id)
        return predictions, unreadable
