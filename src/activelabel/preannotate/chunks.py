"""Write the labels of a pre-annotation run in chunks while the model goes (#1810).

A run of thousands of images used to keep every prediction in memory and write them once at the end: a
failure or a cancel lost all of it. :class:`ChunkWriter` writes them every :data:`CHUNK_IMAGES` images or
:data:`CHUNK_SECONDS` seconds with :func:`activelabel.preannotate.run.apply_predictions`, so the predictions
waiting in memory stay few. A cancel or a failure of the model writes the waiting chunk too; a stop of the
app itself loses only the chunk not yet written, at most :data:`CHUNK_SECONDS` of work (#3560). The same run
continued (:mod:`activelabel.preannotate.resume`) goes on with the images it did not reach, its counts
adding up to what it wrote before.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from activelabel.labels.model import Label
from activelabel.preannotate import marks
from activelabel.preannotate.run import apply_predictions, at_limit
from activelabel.workspace.projects import Project

CHUNK_IMAGES = 1000  # images written together (one write of annotations.json, which holds every image)
CHUNK_SECONDS = 15.0  # and at least this often while predictions arrive: a crash loses at most this (#3560)


class ChunkWriter:
    """Collects the predictions of a run and writes them in chunks, adding up what each write did."""

    def __init__(
        self,
        project_dir: Path,
        current: Callable[[], Project],
        scope: str,
        keep: Iterable[str] | None = None,
        limit: int | None = None,
        chunk: int = CHUNK_IMAGES,
        seconds: float = CHUNK_SECONDS,
        mark: str | None = None,
        earlier: dict[str, int] | None = None,
    ) -> None:
        """Start a writer for one run.

        Args:
            project_dir: folder of the project.
            current: gives the project as it is now before each write; it raises when the project changed
                so that nothing can be written any more (its type or classes).
            scope: ``unlabeled`` or ``unreviewed``: what the run may fill.
            keep: the classes chosen for the run (``None``: every class of the project).
            limit: the run's ``max_detections`` (``None`` for a kind that has none).
            chunk: images written together.
            seconds: the longest time a prediction waits to be written.
            mark: the signature of the run (:func:`activelabel.preannotate.marks.signature`): the images it
                predicts are marked, so a run started again skips them; ``None`` marks nothing.
            earlier: the counts the earlier attempts of a continued run wrote (``None``: a new run).
        """
        self.project_dir = project_dir
        self.current = current
        self.scope = scope
        self.keep = None if keep is None else list(keep)
        self.limit = limit
        self.chunk = chunk
        self.seconds = seconds
        self.mark = mark
        self.pending: dict[str, list[Label]] = {}
        self.counts: dict[str, int] = dict(earlier or {})
        self.writes = 0
        self._oldest = 0.0  # when the oldest waiting prediction arrived

    def add(self, image_id: str, labels: list[Label]) -> bool:
        """Take the labels of one image; write the chunk when it is full or old enough.

        Args:
            image_id: the image.
            labels: the model's labels for it.

        Returns:
            True when this call wrote a chunk.
        """
        if not self.pending:
            self._oldest = time.monotonic()  # the model may have loaded for minutes before: not counted
        self.pending[image_id] = labels
        if len(self.pending) < self.chunk and time.monotonic() - self._oldest < self.seconds:
            return False
        self.flush()
        return True

    def flush(self, last: bool = False) -> None:
        """Write the waiting predictions, if any (see :func:`activelabel.preannotate.run.apply_predictions`).

        The waiting predictions are dropped also when the write fails, so a failure is not written twice.

        Args:
            last: the end of the run: write even with nothing waiting when nothing was written yet, so the
                totals have every count (a model that found no readable image).
        """
        if not self.pending and not (last and not self.writes):
            return
        pending, self.pending = self.pending, {}
        done = apply_predictions(self.project_dir, self.current(), pending, self.scope, self.keep)
        if self.mark:
            marks.record(self.project_dir, self.mark, pending)
        done = {**done, "at_limit": at_limit(pending, self.limit)}  # images the limit may have cut
        for key, value in done.items():
            self.counts[key] = self.counts.get(key, 0) + value
        self.writes += 1

    def totals(self) -> dict[str, Any]:
        """What the writes did so far.

        Returns:
            The summed counts of :func:`activelabel.preannotate.run.apply_predictions` with ``at_limit``
            and ``max_detections`` (empty before the first write).
        """
        return {**self.counts, "max_detections": self.limit} if self.counts else {}
