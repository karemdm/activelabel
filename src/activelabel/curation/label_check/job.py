"""The job that looks for possible label errors with a saved model (global queue, device lane; #605).

Phases: ``environment`` (the model's packages in the training environment), ``predicting`` (the worker
``predict.py`` runs the model on every active image that has labels; cancelling kills it), ``scoring`` (the
numbers of each image, :mod:`activelabel.curation.label_check.check`, without FiftyOne) and ``fiftyone`` (only
when FiftyOne is installed: the numbers written to the project's dataset for the App, see
:mod:`activelabel.curation.label_check.view`; a failure is kept as ``fiftyone_error``). The state and the
per-image results are kept in ``mistakenness.json``: ``scores`` maps an image id to its row (``mistakenness``,
``missing``, ``spurious``, ``hardness`` and, since the own implementation, ``issue``, ``suggested``,
``wrong_class``, ``objects`` and ``part``: what the image was in the model's data split, see
:mod:`activelabel.curation.label_check.parts`; results of earlier checks have the first four only).
``source`` says what the rows came from: ``model`` here, ``estimate`` for the check made without a trained
model (:mod:`activelabel.curation.label_check.estimate_job`). ``scope`` (None: the whole project) is the
cluster or drawn group of the similarity map the check was limited to (#1339): ``{group, drawn, name, ids}``.
``seen_in_training`` counts the scored images the model learnt from, whose numbers are too good.
The labels themselves are never changed.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Collection
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core import optional
from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.core.storage import cached_read, now, read_json
from activelabel.curation.label_check import check as label_check
from activelabel.curation.label_check import folds as label_check_folds
from activelabel.curation.label_check import parts as label_check_parts
from activelabel.curation.label_check import view as label_check_view
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import ToolJob
from activelabel.labels.model import Label, load_annotations
from activelabel.preannotate import options as preannotate_options
from activelabel.preannotate import run as preannotate
from activelabel.training.runs.runner import TrainingRunner
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
KIND = "mistakenness"
#: What the rows came from: a saved model, or the estimate without one (:mod:`.estimate_job`, #1295).
SOURCE = "model"
STATE_FILE = "mistakenness.json"
WORKER = "predict"  # name of the worker process (what cancelling kills)
#: Lowest confidence of a prediction kept: low, so the comparison also sees the doubtful ones.
CONFIDENCE = 0.05
PROGRESS_EVERY = 1.0  # seconds between writes of the progress to the state file
ACTIVE = (QUEUED, RUNNING)


def store(project_dir: Path) -> StateStore:
    """The label-check file of a project.

    Args:
        project_dir: Folder of the project.

    Returns:
        The store of ``mistakenness.json``.
    """
    return StateStore(project_dir, STATE_FILE)


def _saved_in(path: Path) -> dict[str, Any]:
    """The ``scores`` and ``kept`` of a label-check file (shared by :func:`cached_read`: read-only).

    Args:
        path: The ``mistakenness.json`` file.

    Returns:
        ``{"scores": image id to its row, "kept": ids whose label was kept}`` (empty when missing).
    """
    data = read_json(path, {})
    data = data if isinstance(data, dict) else {}
    scores, kept = data.get("scores"), data.get("kept")
    return {
        "scores": dict(scores) if isinstance(scores, dict) else {},
        "kept": list(kept) if isinstance(kept, list) else [],
    }


def saved(project_dir: Path) -> dict[str, Any]:
    """The label-check rows of the images and the ids kept as they are (empty before the first check).

    Args:
        project_dir: Folder of the project.

    Returns:
        ``{"scores": image id to {"mistakenness", ...}, "kept": [...]}`` (shared: read-only).
    """
    return cached_read(store(project_dir).path, _saved_in)


def lifecycle(project_dir: Path) -> ToolJob:
    """The lifecycle of the check (its state is ``mistakenness.json``).

    Args:
        project_dir: Folder of the project.

    Returns:
        The lifecycle.
    """
    return ToolJob.of(store(project_dir), WORKER, "mistakenness_running")


def scope_of(data: dict[str, Any]) -> set[str] | None:
    """The images a check is limited to.

    Args:
        data: The state of the check.

    Returns:
        The ids of its scope, or None when it checks the whole project.
    """
    scope = data.get("scope")
    return set(scope.get("ids") or []) if scope else None


def labelled_images(project_dir: Path, only: Collection[str] | None = None) -> list[dict[str, str]]:
    """The active images with labels whose file exists, as the worker reads them.

    Args:
        project_dir: Folder of the project.
        only: Keep only these images (None keeps all).

    Returns:
        ``[{"id", "path"}]`` with absolute paths.
    """
    annotations = load_annotations(project_dir)
    labelled = {i for i, labels in (annotations.images if annotations else {}).items() if labels}
    manifest = Manifest(project_dir)
    items = []
    for record in manifest.active():
        path = manifest.file_path(record)
        wanted = record.id in labelled and (only is None or record.id in only)
        if wanted and path is not None and path.exists():
            items.append({"id": record.id, "path": str(path.resolve())})
    return items


class _Events:
    """Takes the worker's events: the labels predicted per image, unreadable images and the progress."""

    def __init__(self, state: StateStore, progress: Progress) -> None:
        """Start collecting the events of one check.

        Args:
            state: The label-check file of the project.
            progress: Progress handle of the job.
        """
        self.predictions: dict[str, list[Label]] = {}
        self.logits: dict[str, list[float]] = {}
        self.unreadable: list[str] = []
        self._state = state
        self._progress = progress
        self._last = 0.0

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the worker (``prediction``, ``skipped`` or ``progress``; others are ignored).

        Args:
            event: A JSON event of the worker.
        """
        kind = event.get("event")
        if kind == "prediction":
            self.predictions[str(event["id"])] = preannotate.mask_labels(event.get("labels") or [])
            if isinstance(event.get("logits"), list):
                self.logits[str(event["id"])] = [float(x) for x in event["logits"]]
        elif kind == "skipped":
            self.unreadable.append(str(event.get("id")))
        elif kind == "progress" and time.monotonic() - self._last >= PROGRESS_EVERY:
            self._last = time.monotonic()
            self._state.update(done=event.get("step", 0), total=event.get("steps", 0))
            self._progress.update(done=event.get("step"), total=event.get("steps"))


def start(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    model: int,
    device: str = "auto",
    out_of_fold: bool = False,
    scope: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Queue the check.

    Args:
        runner: The training runner (its queue holds the heavy jobs of every project).
        project: The project.
        project_dir: Folder of the project.
        model: Number of the saved model whose predictions are compared with the labels.
        device: Where the model runs (``auto``, ``cpu``, ``cuda:N`` or ``mps``): the job's lane.
        out_of_fold: Score each image with the model of the fold where it was in validation (see
            :mod:`activelabel.curation.label_check.folds`); ``model`` then only names the version and network.
        scope: Limit the check to these images of the map (``{group, drawn, name, ids}``); None checks all.

    Returns:
        The state saved in ``mistakenness.json``.

    Raises:
        CodedError: ``no_labelled_images`` when no active image (of the scope) has labels;
            ``out_of_fold_unavailable`` when the out-of-fold mode is asked and the version has no K-fold
            models.
        ModelNotFound: unknown model.
        RunnerError: a model that cannot predict on this project (see ``TrainingRunner.predictor``).
        JobRunning: ``mistakenness_running`` when a check is already queued or running.
    """
    runner.predictor(project.id, model)  # refused now rather than in the queue
    if out_of_fold:
        label_check_folds.plan(project_dir, model)
    if not labelled_images(project_dir, scope_of({"scope": scope})):
        raise CodedError("no_labelled_images", "Label some images first: the check compares labels.")
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir),
        {"model": model},
        device=device,
        on_cancel=partial(cancel, runner, project.id, project_dir),
    )
    return lifecycle(project_dir).start(
        runner,
        enqueue,
        source=SOURCE,
        model=model,
        device=device,
        out_of_fold=out_of_fold,
        scope=scope,
        created=now(),
        started="",
        finished="",
        error="",
        fiftyone_error="",
        phase="",
    )


def state_of(runner: TrainingRunner, project_dir: Path) -> dict[str, Any]:
    """The state as the interface shows it (one left queued or running by a previous start is interrupted).

    Args:
        runner: The training runner.
        project_dir: Folder of the project.

    Returns:
        The saved state (``{}`` before the first check); ``source`` is ``model`` for a check saved before the
        estimate existed.
    """
    data = lifecycle(project_dir).state(runner)
    return {"source": SOURCE, **data} if data else data


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path) -> dict[str, Any]:
    """Cancel a queued or running check (its worker is killed; the previous results stay).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.

    Returns:
        The saved state.
    """
    return lifecycle(project_dir).cancel(runner, project_id)


def run(runner: TrainingRunner, project: Project, project_dir: Path, progress: Progress) -> None:
    """Body of the job: predict on the labelled images, then compare the predictions with the labels.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        progress: Progress handle of the job (checked for cancellation).
    """
    state = store(project_dir)
    with state.lock:
        data = state.read()
        if data.get("status") != QUEUED:  # cancelled while waiting
            return
        state.update(status=RUNNING, started=now(), phase="environment", done=0, total=0, message="")
    try:
        items = labelled_images(project_dir, scope_of(data))
        if not items:
            raise CodedError("no_labelled_images", "Label some images first: the check compares labels.")
        events = _Events(state, progress)
        card = _predict(runner, project, project_dir, data, items, events, progress)
        state.update(phase="scoring", done=len(items))
        annotations = load_annotations(project_dir)
        truth = {item["id"]: annotations.images[item["id"]] for item in items} if annotations else {}
        classes = [c if c in project.classes else None for c in card.get("classes") or []]
        result = label_check.score(project.task, truth, events.predictions, events.logits or None, classes)
        parts = _parts(project_dir, card, result, bool(data.get("out_of_fold")))
        for image_id, part in parts.items():
            result[image_id]["part"] = part
        if optional.FIFTYONE:
            state.update(phase="fiftyone")
        fiftyone_error = label_check_view.publish(
            project,
            Manifest(project_dir),
            annotations,
            events.predictions,
            result,
            model=data.get("model"),
            device=data.get("device"),
        )
        state.update(
            status=DONE,
            finished=now(),
            phase="",
            scores=result,
            kept=[],  # the decisions on the rows of the previous check
            unreadable=events.unreadable,
            checked=len(result),
            seen_in_training=sum(part == label_check_parts.TRAIN for part in parts.values()),
            fiftyone_error=fiftyone_error,
        )
    except Cancelled:
        state.update(status=CANCELLED, finished=now(), phase="")
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The label check of project %s failed", project.id)
        state.update(status=FAILED, error=readable_error(exc), finished=now(), phase="")
        raise RecordedFailure from exc


def _predict(
    runner: TrainingRunner,
    project: Project,
    project_dir: Path,
    data: dict[str, Any],
    items: list[dict[str, str]],
    events: _Events,
    progress: Progress,
) -> dict[str, Any]:
    """Run the model (or, out-of-fold, each fold's model on its own images) on the labelled images.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        data: The state of the check (``model``, ``device``, ``out_of_fold``).
        items: The labelled images, as :func:`labelled_images` gives them.
        events: The collector of the worker's events (receives every prediction).
        progress: Progress handle of the job.

    Returns:
        The card of the model whose classes the predictions are in.
    """
    state = store(project_dir)
    if data.get("out_of_fold"):
        plan = label_check_folds.plan(project_dir, int(data["model"]))
        runs = [(number, [i for i in items if i["id"] in set(ids)]) for number, ids in plan.items()]
    else:
        runs = [(int(data["model"]), items)]
    card: dict[str, Any] = {}
    for number, subset in runs:
        if not subset:
            continue
        predictor = runner.predictor(project.id, number)
        card = card or predictor.card
        options = {**preannotate_options.resolve(predictor.kind, None), "confidence": CONFIDENCE}
        runner.predict(
            project.id,
            predictor,
            subset,
            options,
            str(data.get("device") or "auto"),
            progress,
            partial(_phase_then, state, events),
            project_dir / "mistakenness.log",
            partial(_tell, state),
            # a mapped model (public or own, #728) answers in its own categories: its logits do not line up
            # with the project's classes, so only its labels are compared
            logits=predictor.kind == "classification" and not predictor.card.get("mapping"),
        )
        progress.check()
    return card


def _parts(
    project_dir: Path, card: dict[str, Any], result: dict[str, dict[str, Any]], out_of_fold: bool
) -> dict[str, str | None]:
    """What each scored image was for the model that scored it.

    Args:
        project_dir: Folder of the project.
        card: The card of the model.
        result: The rows, by image id.
        out_of_fold: Whether every image was scored by the model of its validation fold.

    Returns:
        Image id to its part (``val`` for all, out-of-fold).
    """
    if out_of_fold:
        return dict.fromkeys(result, label_check_parts.VAL)
    return label_check_parts.label_parts(label_check_parts.parts_of(project_dir, card), list(result))


def _phase_then(state: StateStore, events: _Events, event: dict[str, Any]) -> None:
    """Pass a worker event on, marking the ``predicting`` phase at the first one.

    Args:
        state: The label-check file of the project.
        events: The collector of the events.
        event: A JSON event of the worker.
    """
    if not events.predictions and not events.unreadable and state.read().get("phase") != "predicting":
        state.update(phase="predicting", message="")
    events(event)


def _tell(state: StateStore, message: str) -> None:
    """Show what the environment set-up is doing.

    Args:
        state: The label-check file of the project.
        message: The step being done (a code the interface translates, such as ``train_env_install:torch``).
    """
    state.update(message=message)
