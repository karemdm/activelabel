"""The label check of a classification without a trained model (#1295): the initial estimate as a job.

The automatic mode of the check: with a saved model the check uses it
(:mod:`activelabel.curation.label_check.job`, ``source`` ``model``); without one, a classification is checked
with the embeddings of the similarity map and the groups of the data split (near duplicates of the curation
and the frames of each video, #4438)
(:mod:`activelabel.curation.label_check.estimate`, ``source`` ``estimate``). Both keep their state and rows in
the same ``mistakenness.json``, with the same shape; the estimate has no model, no device and no data split
part. It runs in the CPU lane of the global queue. The labels are never changed. Limited to a scope of the map
(#1339), the estimate still compares every labeled image but keeps the rows of the scope only.
"""

from __future__ import annotations

import logging
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np

from activelabel.core import optional
from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError, ConflictError
from activelabel.core.storage import now
from activelabel.curation.label_check import estimate
from activelabel.curation.label_check import job as label_check_job
from activelabel.curation.label_check import view as label_check_view
from activelabel.images.curation_record import load_duplicate_of
from activelabel.images.manifest import Manifest
from activelabel.images.similarity_index import SimilarityStore
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.scheduler import CPU
from activelabel.labels.model import load_annotations
from activelabel.labels.tasks import Task
from activelabel.training.environment.processes import RunnerError
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
SOURCE = "estimate"


def trained_model(runner: TrainingRunner, project_id: int, project_dir: Path) -> int | None:
    """The saved model the automatic check uses: the current one, else the newest, that can predict here.

    A model the check would refuse (a family that does not predict yet, an own model that is not ready, a
    kind of labels the project no longer has, no class in common) is skipped, so the automatic mode never
    picks a model that then fails (#2250).

    Args:
        runner: The training runner, which says whether a model can predict on the project now.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The model's number, or None when the project has no saved model that can predict.
    """
    models = ModelStore(project_dir)
    current = models.current()
    numbers = [int(card["number"]) for card in models.list()]
    ordered = sorted(numbers, key=lambda n: n != current)  # the current one first, then the newest
    return next((n for n in ordered if _predicts(runner, project_id, n)), None)


def _predicts(runner: TrainingRunner, project_id: int, number: int) -> bool:
    """Whether a saved model can make predictions on the project now.

    Args:
        runner: The training runner.
        project_id: Id of the project.
        number: Number of the saved model.

    Returns:
        False when the runner refuses the model (see ``TrainingRunner.predictor``).
    """
    try:
        runner.predictor(project_id, number)
    except (RunnerError, ModelNotFound):
        return False
    return True


def inputs(project: Project, project_dir: Path) -> tuple[list[str], np.ndarray, list[str], list[str]]:
    """What the estimate looks at: the labeled images that have an embedding, their class and group.

    The group joins the near duplicates of the curation with the frames of each video (#4438).

    Args:
        project: The project (an image labeled with a class it no longer has is left out).
        project_dir: Folder of the project.

    Returns:
        ``(ids, vectors, labels, groups)``, one entry per image.

    Raises:
        CodedError: ``label_check_needs_model`` for a task other than classification;
            ``similarity_map_needed`` without the embeddings of the similarity map; ``no_labelled_images``
            when no active labeled image has one.
    """
    if project.task is not Task.CLASSIFICATION:
        raise CodedError(
            "label_check_needs_model", "Without a trained model only a classification is checked."
        )
    saved = SimilarityStore(project_dir).load_map_vectors()
    if saved is None:
        raise ConflictError(
            "similarity_map_needed", "Compute the similarity map first: the estimate uses it."
        )
    ids, vectors, _ = saved
    annotations = load_annotations(project_dir)
    images = annotations.images if annotations else {}
    labelled = {item["id"] for item in label_check_job.labelled_images(project_dir)}
    rows = [
        n
        for n, image_id in enumerate(ids)
        if image_id in labelled and images[image_id][0].label in project.classes
    ]
    if not rows:
        raise CodedError("no_labelled_images", "Label some images first: the check compares labels.")
    kept = [ids[n] for n in rows]
    labels = [images[image_id][0].label for image_id in kept]
    videos = {record.id: record.video for record in Manifest(project_dir).all_readonly() if record.video}
    return kept, vectors[rows], labels, estimate.groups_of(kept, load_duplicate_of(project_dir), videos)


def check_enough(labels: list[str], groups: list[str]) -> None:
    """Refuse the estimate when there is not enough data (see :func:`estimate.enough`).

    Args:
        labels: The class of each image.
        groups: The group of each image (near duplicates and frames of one video).

    Raises:
        CodedError: ``label_estimate_not_enough``, with the classes and groups needed.
    """
    if not estimate.enough(labels, groups):
        raise CodedError(
            "label_estimate_not_enough",
            "The estimate needs at least 2 classes with 3 different images each.",
            classes=estimate.MIN_CLASSES,
            groups=estimate.MIN_GROUPS,
        )


def start(
    runner: TrainingRunner, project: Project, project_dir: Path, scope: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Queue the estimate (CPU lane).

    Args:
        runner: The training runner (its queue holds the heavy jobs of every project).
        project: The project.
        project_dir: Folder of the project.
        scope: Keep the rows of these images of the map (``{group, drawn, name, ids}``); None keeps all.

    Returns:
        The state saved in ``mistakenness.json``, with ``source`` ``estimate``.

    Raises:
        CodedError: see :func:`inputs` and :func:`check_enough`; ``no_labelled_images`` also when no image of
            the scope is compared.
        JobRunning: ``mistakenness_running`` when a check is already queued or running.
    """
    ids, _, labels, groups = inputs(project, project_dir)
    check_enough(labels, groups)
    only = label_check_job.scope_of({"scope": scope})
    if only is not None and not only.intersection(ids):
        raise CodedError("no_labelled_images", "Label some images first: the check compares labels.")
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        label_check_job.KIND,
        partial(run, project, project_dir),
        {"source": SOURCE},
        device=CPU,
        on_cancel=partial(label_check_job.cancel, runner, project.id, project_dir),
    )
    return label_check_job.lifecycle(project_dir).start(
        runner,
        enqueue,
        source=SOURCE,
        model=None,
        device=CPU,
        out_of_fold=False,
        scope=scope,
        created=now(),
        started="",
        finished="",
        error="",
        fiftyone_error="",
        phase="",
    )


def run(project: Project, project_dir: Path, progress: Progress) -> None:
    """Body of the job: estimate the rows of the labeled images, then show them in FiftyOne if installed.

    Args:
        project: The project.
        project_dir: Folder of the project.
        progress: Progress handle of the job (checked before the results are saved).
    """
    state = label_check_job.store(project_dir)
    with state.lock:
        data = state.read()
        if data.get("status") != QUEUED:  # canceled while waiting
            return
        state.update(status=RUNNING, started=now(), phase="scoring", done=0, total=0, message="")
    try:
        ids, vectors, labels, groups = inputs(project, project_dir)
        check_enough(labels, groups)
        result = estimate.estimate_rows(ids, vectors, labels, groups) or {}
        only = label_check_job.scope_of(data)
        if only is not None:
            result = {image_id: row for image_id, row in result.items() if image_id in only}
        progress.check()
        if optional.FIFTYONE:
            state.update(phase="fiftyone")
        manifest = Manifest(project_dir)
        annotations = load_annotations(project_dir)
        fiftyone_error = label_check_view.publish(project, manifest, annotations, {}, result, source=SOURCE)
        state.update(
            status=DONE,
            finished=now(),
            phase="",
            scores=result,
            kept=[],  # the decisions on the rows of the previous check
            unreadable=[],
            checked=len(result),
            seen_in_training=0,
            fiftyone_error=fiftyone_error,
        )
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The label estimate of project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), phase="")
        raise RecordedFailure from exc
