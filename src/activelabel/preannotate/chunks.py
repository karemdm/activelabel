"""Write the labels of a pre-annotation run in chunks while the model goes (#1810).

A run of thousands of images used to keep every prediction in memory and write them once at the end: a
failure or a cancel lost all of it. :class:`ChunkWriter` writes them every :data:`CHUNK_IMAGES` images or
:data:`CHUNK_SECONDS` seconds with :func:`activelabel.preannotate.run.apply_predictions`, so the predictions
waiting in memory stay few. A cancel or a failure of the model writes the waiting chunk too; a stop of the
app itself loses only the chunk not yet written, at most :data:`CHUNK_SECONDS` of work (#3560). The same run
continued (:mod:`activelabel.preannotate.resume`) goes on with the images it did not reach, its counts
adding up to what it wrote before.

Each chunk is kept whole: right before its labels are saved, the confidence summaries of its images (active
learning) and the chunk itself (:func:`activelabel.preannotate.marks.begin`: its marks, the run's counts and
what its labels will be); then its labels; then the marks of its images together with the run's counts
(:func:`activelabel.preannotate.marks.record`). A run that dies between two chunks continues with summaries
and counts that match the images it skips (#4523); one that dies between the labels and the marks of a chunk
has that chunk marked when it is continued (:func:`activelabel.preannotate.marks.settle`, #4554).
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable, Iterable
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.labels.model import Label
from activelabel.preannotate import marks
from activelabel.preannotate.run import apply_predictions, at_limit
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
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
        run: int | None = None,
        summaries: Callable[[dict[str, Any]], None] | None = None,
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
            run: number of the run: its counts are kept with the marks of each chunk (``None``: not kept).
            summaries: keeps the confidence summaries of the images of each chunk written (``None``: none).
        """
        self.project_dir = project_dir
        self.current = current
        self.scope = scope
        self.keep = None if keep is None else list(keep)
        self.limit = limit
        self.chunk = chunk
        self.seconds = seconds
        self.mark = mark
        self.run = run
        self.summaries = summaries
        self.pending: dict[str, list[Label]] = {}
        self.pending_summaries: dict[str, Any] = {}
        self.counts: dict[str, int] = dict(earlier or {})
        self.writes = 0
        self._oldest = 0.0  # when the oldest waiting prediction arrived

    def add(self, image_id: str, labels: list[Label], summary: dict[str, Any] | None = None) -> bool:
        """Take the labels of one image; write the chunk when it is full or old enough.

        Args:
            image_id: the image.
            labels: the model's labels for it.
            summary: the summary of the model's confidence on it (``None``: the model sent none).

        Returns:
            True when this call wrote a chunk.
        """
        if not self.pending:
            self._oldest = time.monotonic()  # the model may have loaded for minutes before: not counted
        self.pending[image_id] = labels
        if summary is not None:
            self.pending_summaries[image_id] = summary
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
        summaries, self.pending_summaries = self.pending_summaries, {}
        settled: dict[str, bool] = {}
        limited = at_limit(pending, self.limit)  # images the limit may have cut
        kept = partial(self._before_labels, summaries, limited, settled)
        project = self.current()
        done = apply_predictions(self.project_dir, project, pending, self.scope, self.keep, settled, kept)
        self.counts = self._added({**done, "at_limit": limited})
        self.writes += 1
        if self.mark:  # after the labels and summaries: an image is marked once its chunk is kept whole
            marks.record(self.project_dir, self.mark, settled, self.run, self.counts)

    def _added(self, done: dict[str, int]) -> dict[str, int]:
        """The run's counts with those of a chunk added.

        Args:
            done: the counts of the chunk.

        Returns:
            A new dict: the summed counts.
        """
        counts = dict(self.counts)
        for key, value in done.items():
            counts[key] = counts.get(key, 0) + value
        return counts

    def _before_labels(
        self,
        summaries: dict[str, Any],
        limited: int,
        settled: dict[str, bool],
        done: dict[str, int],
        labels: dict[str, list[Label] | None],
    ) -> None:
        """Keep the summaries of a chunk and the chunk itself right before its labels are saved (#4554).

        Args:
            summaries: image id -> its confidence summary.
            limited: images of the chunk the limit may have cut.
            settled: image id -> whether a suggestion waits on it after the write.
            done: the counts of the write.
            labels: image id -> its labels as the write leaves them.
        """
        self._keep_summaries(summaries)
        if self.mark and self.run is not None:
            counts = self._added({**done, "at_limit": limited})
            marks.begin(self.project_dir, self.mark, settled, self.run, counts, labels)

    def _keep_summaries(self, summaries: dict[str, Any]) -> None:
        """Keep the confidence summaries of the images of a chunk just written.

        A failure to keep them is logged, not raised: the labels are written, only the ranking of these
        images is lost.

        Args:
            summaries: image id -> its summary.
        """
        if self.summaries is None or not summaries:
            return
        try:
            self.summaries(summaries)
        except OSError:
            LOG.warning("The confidence summaries of %s images were not kept", len(summaries), exc_info=True)

    def totals(self) -> dict[str, Any]:
        """What the writes did so far.

        Returns:
            The summed counts of :func:`activelabel.preannotate.run.apply_predictions` with ``at_limit``
            and ``max_detections`` (empty before the first write).
        """
        return {**self.counts, "max_detections": self.limit} if self.counts else {}
