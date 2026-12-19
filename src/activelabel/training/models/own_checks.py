"""The check run of an own model (#728): read its files and run it on a few images before it can pre-annotate.

An own model (:mod:`activelabel.training.models.own_models`) pre-annotates only after a check of its current
settings worked. The check is a job of the global queue: the worker ``predict.py`` opens the model in the
training environment (safely, see ``workers/own_model.py``), reports what its files say (kind of task,
categories, input size, architecture...), which is kept in the card's ``detected``, and runs it on
``CHECK_IMAGES`` images
of the project with its own category names. Nothing is written to the annotations: the card's ``check`` keeps
the outcome (``status``, ``images``, ``objects``, ``found``: objects per category, ``needs``: settings still
missing, ``error``, with ``error_code`` and ``error_params`` when the failure has a code) and the ``digest``
of the settings it ran with (``own_models.run_digest``).

States of ``check.status``: ``pending`` (never run, or the settings changed), ``queued``, ``running``,
``done``, ``needs`` (the files did not say everything: the person must choose the rest), ``failed`` and
``cancelled``.
"""

from __future__ import annotations

import logging
from collections import Counter
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.errors import CodedError
from activelabel.core.storage import now
from activelabel.images.manifest import ACTIVE as ACTIVE_IMAGE
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Progress, RecordedFailure, readable_error
from activelabel.jobs.tool_job import ToolJob
from activelabel.preannotate import options as preannotate_options
from activelabel.training.models.own_models import CHECK_IMAGES, detected_fields, effective, run_digest
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.runner import TrainingRunner
from activelabel.training.runs.worker_run import failure_fields
from activelabel.workspace.projects import Project

LOG = logging.getLogger(__name__)
KIND = "own_check"
WORKER = "own-check"  # name of the worker process (what cancelling kills)
NEEDS = "needs"
ACTIVE = (QUEUED, RUNNING)


def sample(project_dir: Path, count: int = CHECK_IMAGES) -> list[dict[str, str]]:
    """Images of the project to check a model on, spread over the project.

    Args:
        project_dir: folder of the project.
        count: how many.

    Returns:
        ``[{"id", "path"}]`` of up to ``count`` active images whose file exists, evenly spaced.
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    found = []
    for image_id, record in records.items():
        path = manifest.file_path(record) if record.status == ACTIVE_IMAGE else None
        if path is not None and path.exists():
            found.append({"id": image_id, "path": str(path.resolve())})
    if len(found) <= count:
        return found
    step = len(found) / count
    return [found[int(i * step)] for i in range(count)]


def lifecycle(project_dir: Path, number: int) -> ToolJob:
    """The lifecycle of the check of one own model (the ``check`` of its card).

    Args:
        project_dir: Folder of the project.
        number: Number of the saved model.

    Returns:
        The lifecycle.
    """
    store = ModelStore(project_dir)
    return ToolJob(
        store.lock,
        partial(_check_of, store, number),
        partial(_set_check, store, number),
        WORKER,
        "own_check_running",
    )


def _check_of(store: ModelStore, number: int) -> dict[str, Any]:
    """The ``check`` of a model's card.

    Args:
        store: The saved models of the project.
        number: Number of the saved model.

    Returns:
        A copy of the check (``{}`` before the first one).

    Raises:
        ModelNotFound: unknown model.
    """
    return dict(store.get(number).get("check") or {})


def _set_check(store: ModelStore, number: int, **fields: Any) -> dict[str, Any]:
    """Change some fields of the ``check`` of a model's card.

    Args:
        store: The saved models of the project.
        number: Number of the saved model.
        **fields: The fields to set.

    Returns:
        The check after the change.
    """
    return dict(store.set_check(number, **fields)["check"])


class _Events:
    """Takes the worker's events: what the files say, the labels per image and the unreadable images."""

    def __init__(self) -> None:
        """Start empty."""
        self.found: dict[str, Any] = {}
        self.needs: list[str] = []
        self.counts: Counter[str] = Counter()
        self.images = 0
        self.with_objects = 0
        self.unreadable = 0

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the worker (``inspected``, ``prediction`` or ``skipped``; others are ignored).

        Args:
            event: A JSON event of the worker.
        """
        kind = event.get("event")
        if kind == "inspected":
            self.found = dict(event.get("found") or {})
            self.needs = [str(n) for n in event.get("needs") or []]
        elif kind == "prediction":
            labels = event.get("labels") or []
            self.images += 1
            self.with_objects += 1 if labels else 0
            self.counts.update(str(lb.get("label")) for lb in labels)
        elif kind == "skipped":
            self.unreadable += 1


def start(runner: TrainingRunner, project: Project, project_dir: Path, number: int) -> dict[str, Any]:
    """Queue the check of an own model (one at a time per model).

    Args:
        runner: The training runner (its queue holds the heavy jobs of every project).
        project: The project.
        project_dir: Folder of the project.
        number: Number of the saved model.

    Returns:
        The card, its check queued.

    Raises:
        ModelNotFound: unknown model.
        CodedError: ``own_model_not_own`` (another kind of model), ``own_check_running``,
            ``own_check_no_images`` (the project has no image to run it on).
        RunnerError: a model whose kind does not fit the project (see ``TrainingRunner.predictor``).
    """
    store = ModelStore(project_dir)
    card = store.get(number)
    if card.get("source") != "own":
        raise CodedError("own_model_not_own", "Only a model sent as a file or Hub id is checked this way.")
    if state_of(runner, project_dir, number).get("status") in ACTIVE:
        raise CodedError("own_check_running", "This model is being checked.")
    runner.predictor(project.id, number, checking=True)  # refused now rather than in the queue
    if not sample(project_dir, 1):
        raise CodedError(
            "own_check_no_images", "Add images to the project first: the check runs the model on a few."
        )
    enqueue = partial(
        runner.enqueue_tool,
        project.id,
        KIND,
        partial(run, runner, project, project_dir, number),
        {"model": number},
        on_cancel=partial(cancel, runner, project.id, project_dir, number),
    )
    lifecycle(project_dir, number).start(
        runner, enqueue, created=now(), started="", finished="", error="", error_code="", message=""
    )
    return store.get(number)


def state_of(runner: TrainingRunner, project_dir: Path, number: int) -> dict[str, Any]:
    """The check as the interface shows it (one left queued or running by a previous start is interrupted).

    Args:
        runner: The training runner.
        project_dir: Folder of the project.
        number: Number of the saved model.

    Returns:
        The card's ``check``.
    """
    return lifecycle(project_dir, number).state(runner)


def cancel(runner: TrainingRunner, project_id: int, project_dir: Path, number: int) -> dict[str, Any]:
    """Cancel a queued or running check (its worker is killed).

    Args:
        runner: The training runner.
        project_id: Id of the project.
        project_dir: Folder of the project.
        number: Number of the saved model.

    Returns:
        The card's ``check``.
    """
    return lifecycle(project_dir, number).cancel(runner, project_id)


def _tell(project_dir: Path, number: int, message: str) -> None:
    """Show what the environment set-up is doing.

    Args:
        project_dir: Folder of the project.
        number: Number of the saved model.
        message: The step being done (a code the interface translates, such as ``train_env_install:torch``).
    """
    ModelStore(project_dir).set_check(number, message=message)


def run(runner: TrainingRunner, project: Project, project_dir: Path, number: int, progress: Progress) -> None:
    """Body of the job: open the model, keep what its files say, run it on a few images.

    Args:
        runner: The training runner (environment, worker processes).
        project: The project.
        project_dir: Folder of the project.
        number: Number of the saved model.
        progress: Progress handle of the job (checked for cancellation).
    """
    store = ModelStore(project_dir)
    if (store.get(number).get("check") or {}).get("status") != QUEUED:  # cancelled while waiting
        return
    store.set_check(number, status=RUNNING, started=now())
    events = _Events()
    try:
        predictor = runner.predictor(project.id, number, checking=True)
        items = sample(project_dir)
        options = preannotate_options.resolve(predictor.kind or "classification", None)
        runner.predict(
            project.id,
            predictor,
            items,
            options,
            "auto",
            progress,
            events,
            store.path(number) / "check.log",
            partial(_tell, project_dir, number),
            worker=WORKER,
        )
        progress.check()
        card = store.update(number, detected=detected_fields(store.get(number), events.found))
        fields: dict[str, Any] = {"finished": now(), "message": "", "needs": events.needs}
        if events.needs:
            store.set_check(number, status=NEEDS, **fields)
            return
        store.set_check(
            number,
            status=DONE,
            digest=run_digest(effective(card)),
            images=events.images,
            with_objects=events.with_objects,
            objects=sum(events.counts.values()),
            found=dict(events.counts.most_common(20)),
            unreadable=events.unreadable,
            **fields,
        )
    except Cancelled:
        store.set_check(number, status=CANCELLED, finished=now())
        raise
    except Exception as exc:  # noqa: BLE001 - shown to the person
        LOG.exception("The check of model %s of project %s failed", number, project.id)
        if events.found:  # what the files said is kept, even when the model could not run
            store.update(number, detected=detected_fields(store.get(number), events.found))
        failure = failure_fields(exc)  # its code, when the failure has one (``own_model_obb_project``...)
        store.set_check(
            number,
            status=FAILED,
            error=readable_error(exc),
            error_code=failure["error_code"],
            error_params=failure["error_params"],
            finished=now(),
            message="",
        )
        raise RecordedFailure from exc
