"""Predictions of a saved model on a project's images (docs/TRAINING.md).

A pre-annotation run is a job of the training queue that writes the predictions as labels; other jobs (label
checks, curation) ask for predictions through :meth:`Predictions.predict`. Both run ``workers/predict.py`` in
the training environment on a model checked for the project (:class:`Predictor`).
"""

from __future__ import annotations

import json
import logging
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, fields
from functools import partial
from pathlib import Path
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.core.storage import RUN_CONFIG_FILE, RUN_SPEC_FILE, now
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled, Job, Progress, RecordedFailure
from activelabel.labels.model import Label, load_annotations_readonly
from activelabel.preannotate import marks, resume, signals
from activelabel.preannotate import options as preannotate_options
from activelabel.preannotate import run as preannotate
from activelabel.preannotate.chunks import ChunkWriter
from activelabel.training.catalog.public_models import get_public
from activelabel.training.catalog.registry import get_model
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.environment import weights_cache
from activelabel.training.environment.processes import (
    EXTRA_PACKAGES,
    NOT_SUPPORTED,
    PROGRESS_EVERY,
    WORKERS_DIR,
    ProcessRunner,
    RunConflict,
    RunnerError,
    send_message,
)
from activelabel.training.environment.shell import kill_tree, remove_tree
from activelabel.training.models.own_models import blocker, effective, input_defaults
from activelabel.training.models.own_models import packages as own_packages
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.training.runs.auto_resume import restart_note
from activelabel.training.runs.config import RunConfig

LOG = logging.getLogger(__name__)
JOB_FIELDS = frozenset(f.name for f in fields(Job))  # what a line of the job history gives back to a Job
PREDICT_SCRIPT = WORKERS_DIR / "predict.py"
WEIGHTS_MESSAGE = "weights_download"  # the run step while a public model downloads its weights (first run)


class _PredictionEvents:
    """Collects the events of a pre-annotation process: labels and confidence per image, unreadable images."""

    def __init__(
        self,
        runs: preannotate.PreannotationStore,
        number: int,
        progress: Progress,
        total: int,
        min_region: float = preannotate.MIN_REGION,
        simplify: float = preannotate.SIMPLIFY,
        writer: ChunkWriter | None = None,
        offset: int = 0,
    ) -> None:
        """Start collecting events of one pre-annotation run.

        Args:
            runs: store of the pre-annotation runs.
            number: number of the pre-annotation run.
            progress: progress handle of the job.
            total: number of images sent to the process (used until it reports its own total).
            min_region: smallest mask region kept, as a share of the image.
            simplify: outline simplification of the masks, as a share of the perimeter.
            writer: writes the labels in chunks while the run goes (#1810); None keeps them in
                ``predictions``.
            offset: the images earlier attempts of a continued run already wrote (#3560), added to the
                progress the process reports.
        """
        self.writer = writer
        self.predictions: dict[str, list[Label]] = {}
        # the confidence summary of each image (active learning), when no writer keeps it with its chunk
        self.signals: dict[str, dict[str, Any]] = {}
        self.min_region = min_region
        self.simplify = simplify
        self.unreadable: list[str] = []
        self._runs = runs
        self._number = number
        self._progress = progress
        self._total = total
        self._offset = offset
        self._last = 0.0

    def __call__(self, event: dict[str, Any]) -> None:
        """Take one event of the process (``prediction``, ``skipped``, ``device`` or ``progress``).

        Args:
            event: a JSON event of the process; other kinds are ignored.
        """
        kind = event.get("event")
        if kind == "prediction":
            labels = preannotate.mask_labels(event.get("labels") or [], self.min_region, self.simplify)
            summary = event["signals"] if isinstance(event.get("signals"), dict) else None
            if self.writer is None:
                self.predictions[str(event["id"])] = labels
                if summary is not None:
                    self.signals[str(event["id"])] = summary
            elif self.writer.add(str(event["id"]), labels, summary):  # kept with its chunk (#4523)
                self._runs.update(self._number, counts=self.writer.totals())
        elif kind == "skipped":
            self.unreadable.append(str(event.get("id")))
        elif kind == "device":  # the device the model really runs on, when it is not the one asked for
            self._runs.update(self._number, device_used=str(event.get("used")))
        elif kind == "progress" and time.monotonic() - self._last >= PROGRESS_EVERY:
            self._last = time.monotonic()
            # the first image done also ends the download of the weights (WEIGHTS_MESSAGE)
            done = self._offset + int(event.get("step") or 0)
            total = self._offset + int(event.get("steps") or self._total)
            self._runs.update(self._number, done=done, total=total, message="")
            self._progress.update(done=done, total=total)


def weights_pending(public: Any, workspace: Path) -> bool:
    """Whether a run must first download the weights of its model (a public model not kept in the cache yet).

    Args:
        public: The public model of the run (``None`` for a model trained here or an own model).
        workspace: The workspace folder, where the weights cache is.

    Returns:
        True when the weights are not in the cache, so the screen says they are downloading.
    """
    if public is None:
        return False
    return not weights_cache.has_model(workspace, weights_cache.public_key(public.id))


def _readable_items(project_dir: Path, image_ids: list[str]) -> list[dict[str, str]]:
    """The images of a run that can be read, as the worker gets them.

    Args:
        project_dir: folder of the project.
        image_ids: the images the run is for.

    Returns:
        One ``{id, path}`` per image whose file exists.

    Raises:
        RunnerError: none of the images could be read.
    """
    manifest = Manifest(project_dir)
    records = manifest.load()
    items = []
    for image_id in image_ids:
        path = manifest.file_path(records[image_id])
        if path is not None and path.exists():
            items.append({"id": image_id, "path": str(path.resolve())})
    if not items:
        raise RunnerError("None of the images of this task could be read.", "preannotation_images_unreadable")
    return items


def _check_unchanged(before: Any, now_project: Any) -> None:
    """Refuse to write when the project's type or classes changed while the model ran.

    Args:
        before: the project when the run started.
        now_project: the project now.

    Raises:
        RunnerError: the type or the classes are not the same any more.
    """
    if now_project.task is not before.task or list(now_project.classes) != list(before.classes):
        raise RunnerError(
            "The project's type or classes changed while the pre-annotation was running: "
            "nothing was written. Run it again.",
            "preannotation_project_changed",
        )


def _unchanged_project(before: Any, load: Callable[[], Any]) -> Any:
    """The project now, before a chunk of a run is written.

    Args:
        before: the project when the run started.
        load: reads the project as it is now.

    Returns:
        The project as it is now.

    Raises:
        RunnerError: its type or classes changed while the model ran (see :func:`_check_unchanged`).
    """
    now_project = load()
    _check_unchanged(before, now_project)
    return now_project


def _keep_weights_after_cancel(public: Any, events: _PredictionEvents | None, tmp: Path | None) -> None:
    """Record the weights of a public model after a canceled run that already predicted an image.

    The first image is done only after the download ended, so the weights are all in the cache: the next
    run (and the form) must not say they are downloaded again (#3184).

    Args:
        public: The public model of the run (``None`` for a model trained here or an own model).
        events: The events of the run (None when it stopped before the model ran).
        tmp: The temporary folder of the job (``<workspace>/training/tmp/<job>``; None before it exists).
    """
    if tmp is None or public is None or events is None or events.writer is None:
        return
    if events.writer.totals():
        weights_cache.remember_model(weights_cache.workspace_of(tmp), weights_cache.public_key(public.id))


def _paused_job(job: Job, project_id: int, number: int) -> bool:
    """Whether a job is the paused job of a pre-annotation run.

    Args:
        job: a job, in memory or from the history.
        project_id: id of the project.
        number: number of the pre-annotation run.

    Returns:
        True for a pre-annotation job of this run whose ``params`` say it is paused.
    """
    same = job.kind == "preannotate" and job.project_id == project_id
    return same and job.params.get("number") == number and bool(job.params.get("paused"))


def _chunk_writer(
    project_dir: Path,
    current: Callable[[], Any],
    run: dict[str, Any],
    options: dict[str, Any],
    keep: list[str] | None,
    sig: str,
    kind: str,
) -> ChunkWriter:
    """The writer of the labels of a pre-annotation run (#1810), going on from its earlier counts (#3560).

    Each chunk also keeps the confidence summaries of its images and the run's counts with its marks (#4523).

    Args:
        project_dir: folder of the project.
        current: gives the project as it is now; raises once it changed so that nothing can be written.
        run: the stored run.
        options: the resolved settings of the run.
        keep: the classes chosen for the run (``None``: all).
        sig: the signature of the model with these settings.
        kind: the kind of the model (kept with the confidence summaries).

    Returns:
        The writer, marking the images it writes with ``sig``.
    """
    number = int(run["number"])
    return ChunkWriter(
        project_dir,
        current,
        str(run["scope"]),
        keep,
        options.get("max_detections"),
        mark=sig,
        earlier=resume.earlier_counts(run),
        run=number,
        summaries=partial(signals.save, project_dir, number, kind, options.get("confidence")),
    )


def _keep_written(
    runs: preannotate.PreannotationStore,
    number: int,
    events: _PredictionEvents | None,
    status: str,
    error: str = "",
    code: str = "",
    params: dict[str, Any] | None = None,
) -> None:
    """End a canceled or failed run, writing first the predictions it made (#1810: a stop loses little).

    A run the app stopped by closing is left ``running`` with what it wrote, for the next start (#3829).

    Args:
        runs: store of the pre-annotation runs.
        number: number of the run.
        events: the events of the run (None when it stopped before the model ran).
        status: ``cancelled``, ``failed`` or ``running`` (the app is closing).
        error: the message of a failure.
        code: the translation code of the failure (``error.<code>``), when it has one.
        params: the values the translated text names.
    """
    counts: dict[str, Any] = {}
    if events is not None and events.writer is not None:
        try:
            events.writer.flush()
        except Exception:  # noqa: BLE001 - the run ends anyway; the waiting chunk is lost, and logged
            LOG.warning("The last predictions of run %s could not be written", number, exc_info=True)
        counts = events.writer.totals()
    fields: dict[str, Any] = {"counts": counts} if counts else {}
    runs.update(
        number,
        status=status,
        finished=now(),
        phase="",
        **fields,
        **({"error": error, "error_code": code, "error_params": dict(params or {})} if error else {}),
    )


def _resumed_counts(run: dict[str, Any], options: dict[str, Any], removed: Any) -> dict[str, Any]:
    """The counts of a continued run that had nothing left to predict: those of its earlier attempts.

    Args:
        run: the stored run.
        options: the resolved settings of the run.
        removed: the classes of the model the project does not have.

    Returns:
        The summed counts of its chunks, with ``max_detections``, ``unreadable`` and ``removed_classes``.
    """
    unreadable = int((run.get("counts") or {}).get("unreadable") or 0)
    return {
        **resume.earlier_counts(run),
        "max_detections": options.get("max_detections"),
        "unreadable": unreadable,
        "removed_classes": removed,
    }


def _end_done(runs: preannotate.PreannotationStore, number: int, total: int, counts: dict[str, Any]) -> None:
    """End a run as done, with its counts; the counts kept with its marks are no longer needed.

    Args:
        runs: store of the pre-annotation runs.
        number: number of the run.
        total: the images of its whole choice (every attempt).
        counts: the final counts of the run.
    """
    runs.update(number, status=DONE, finished=now(), phase="", done=total, total=total, counts=counts)
    marks.forget_run(runs.file.parent, number)


@dataclass(frozen=True)
class Predictor:
    """A saved model checked for predicting on a project's images (:meth:`TrainingRunner.predictor`).

    Attributes:
        card: the model card.
        folder: the model's folder.
        public: the catalog entry of a public model; None for a model trained here.
        model: the catalog model of a model trained here; None for a public model.
        kind: kind of task of the model (``classification``, ``detection``...).
        project: the project, as it is now.
        removed: classes of the model the project does not have.
        packages: packages the worker needs in the training environment.
        checking: an own model run by its check (#728): its settings may still be incomplete and it predicts
            its own category names (no mapping).
    """

    card: dict[str, Any]
    folder: Path
    public: Any
    model: ModelSpec | None
    kind: str
    project: Any
    removed: list[str]
    packages: tuple[str, ...]
    checking: bool = False


class Predictions(ProcessRunner):
    """Pre-annotation runs and predictions with saved models (a base of ``TrainingRunner``)."""

    def enqueue_preannotation(self, project_id: int, number: int) -> None:
        """Queue a stored pre-annotation run (in the same queue as the training runs).

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.
        """
        try:
            run = preannotate.PreannotationStore(self._project_dir(project_id)).get(number)
            device = str(run.get("device") or "auto")
            note = restart_note(run)  # resumed by itself after a restart: the Activity says so (#3436)
        except preannotate.RunNotFound:
            device, note = "auto", {}  # deleted meanwhile: the job ends at once
        job = self._jobs.submit(
            project_id,
            "preannotate",
            lambda p: self._preannotate(project_id, number, p),
            {"number": number, **note},
            device=self._lane(device),
        )
        with self._lock:
            self._pre_jobs[(project_id, number)] = job.id

    def cancel_preannotation(self, project_id: int, number: int) -> None:
        """Cancel a queued or running pre-annotation (the chunks already written stay, #1810).

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.

        Raises:
            preannotate.RunNotFound: unknown run.
        """
        runs = preannotate.PreannotationStore(self._project_dir(project_id))
        run = runs.get(number)
        if run["status"] not in UNFINISHED:
            return
        with self._lock:
            job_id = self._pre_jobs.get((project_id, number))
            proc = self._export_procs.get((project_id, number, "predict"))
        if job_id:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)
        if run["status"] == QUEUED:
            runs.update(number, status=CANCELLED, finished=now())
            with self._lock:
                self._pre_jobs.pop((project_id, number), None)
        else:
            deadline = time.monotonic() + 10
            while runs.get(number)["status"] == RUNNING and time.monotonic() < deadline:
                time.sleep(0.05)

    def pause_preannotation(self, project_id: int, number: int) -> None:
        """Pause a running pre-annotation (#3435): it stops now, writing the chunk in progress first.

        It ends ``cancelled`` with ``paused`` set, and its job too, so the screens say Paused and offer
        Resume, which goes on with the images it did not reach (:mod:`activelabel.preannotate.resume`).

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.

        Raises:
            preannotate.RunNotFound: unknown run.
            RunConflict: ``preannotation_not_pausable`` for a run that is not running.
        """
        runs = preannotate.PreannotationStore(self._project_dir(project_id))
        if runs.get(number)["status"] != RUNNING:
            raise RunConflict("Only a running pre-annotation can be paused.", "preannotation_not_pausable")
        runs.update(number, paused=True)
        with self._lock:
            job_id = self._pre_jobs.get((project_id, number))
        self.tag_paused(job_id)
        self.cancel_preannotation(project_id, number)

    def tag_paused(self, job_id: str | None) -> None:
        """Mark the job of a paused run, so the Activity says Paused and offers Resume (#3435).

        Args:
            job_id: id of the job of the run (None: the run has no job in memory, nothing to mark).
        """
        if job_id is None:
            return
        try:
            self._jobs.get(job_id).params["paused"] = True
        except KeyError:  # the job already ended and left the memory: the run itself says it is paused
            pass

    def clear_paused(self, project_id: int, number: int) -> None:
        """The paused job of a pre-annotation that goes on again stops saying Paused in the Activity (#3435).

        Its line says it was canceled; only the line of a run that is paused now offers Resume.

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.
        """
        history = self._jobs.history
        stored = (
            [Job(**{k: v for k, v in e.items() if k in JOB_FIELDS}) for e in history.list()]
            if history
            else []
        )
        for job in [*self._jobs.list(), *stored]:
            if _paused_job(job, project_id, number):
                job.params["paused"] = False
                if history is not None:
                    history.record(job)

    def _preannotate(self, project_id: int, number: int, progress: Progress) -> None:
        """Job of a pre-annotation: check the model and project, predict, then write the labels.

        The confidence summary of each image is kept for active learning with the chunk of its labels
        (:mod:`activelabel.preannotate.signals`). A continued run with no image left ends done (#4523).
        The labels are written in chunks while the model goes (:class:`ChunkWriter`, #1810); a cancel or a
        failure writes the waiting chunk first. Nothing more is written once the project's type or classes
        changed. The outcome (done with counts, canceled or failed with a readable error, with the counts of
        what was written) is written on the run; a cancel or a failure ends the job the same way.

        Args:
            project_id: id of the project.
            number: number of the pre-annotation run.
            progress: progress handle of the job (checked for cancellation).
        """
        project_dir = self._project_dir(project_id)
        runs = preannotate.PreannotationStore(project_dir)
        try:
            run = runs.get(number)
        except preannotate.RunNotFound:
            run = None
        if run is None or run["status"] != QUEUED:  # deleted, or canceled while waiting
            with self._lock:
                self._pre_jobs.pop((project_id, number), None)
            return
        runs.update(number, status=RUNNING, started=now(), phase="environment")
        tmp: Path | None = None
        events: _PredictionEvents | None = None
        try:
            predictor = self.predictor(project_id, int(run["model"]))
            project, kind, removed = predictor.project, predictor.kind, predictor.removed
            image_ids, options, keep, sig = self._preannotate_targets(project_dir, run, predictor)
            if not image_ids:  # a continued run that had written every image before it stopped (#4523)
                _end_done(runs, number, resume.written(run), _resumed_counts(run, options, removed))
                return
            items = _readable_items(project_dir, image_ids)

            update = partial(send_message, partial(runs.update, number))
            self.environment.ensure([*predictor.packages, *EXTRA_PACKAGES], progress.check, update)
            progress.check()
            offset = resume.written(run)  # a continued run (#3560): what its earlier attempts wrote
            runs.update(number, phase="predicting", message="", total=offset + len(items), done=offset)
            self.tmp_root.mkdir(parents=True, exist_ok=True)
            prefix = f"{weights_cache.PUBLIC_PREFIX}{number}-" if predictor.public else f"p{number}-"
            # a public model keeps its weights between runs (#1809)
            tmp = Path(tempfile.mkdtemp(prefix=prefix, dir=self.tmp_root))
            if weights_pending(predictor.public, weights_cache.workspace_of(tmp)):
                runs.update(number, message=WEIGHTS_MESSAGE)
            device = str(run.get("device") or "auto")
            spec = self.prediction_spec(predictor, items, options, keep, device, run.get("prompts"))
            spec_file = tmp / RUN_SPEC_FILE
            spec_file.write_text(json.dumps(spec), encoding="utf-8")
            current = partial(_unchanged_project, project, partial(self._project, project_id))
            writer = _chunk_writer(project_dir, current, run, options, keep, sig, kind)
            events = _PredictionEvents(
                runs,
                number,
                progress,
                len(items),
                float(options.get("min_region", preannotate.MIN_REGION)),
                float(options.get("simplify", preannotate.SIMPLIFY)),
                writer,
                offset,
            )
            script = self._scripts(kind).parent / PREDICT_SCRIPT.name
            cmd = [str(self.environment.python()), str(script), str(spec_file)]
            log_file = preannotate.log_path(project_dir, number)
            log_file.parent.mkdir(parents=True, exist_ok=True)
            self._run_export(
                project_id, number, "predict", cmd, tmp, log_file, progress, events, "pre-annotation"
            )
            writer.flush(last=True)
            counts: dict[str, Any] = writer.totals()
            counts["unreadable"] = len(events.unreadable)
            counts["removed_classes"] = removed  # classes of the model the project does not have
            _end_done(runs, number, offset + len(items), counts)
            if predictor.public:
                key = weights_cache.public_key(predictor.public.id)
                weights_cache.remember_model(weights_cache.workspace_of(tmp), key)
        except Cancelled:
            # the app is closing: it stays running, as after a crash, for the next start (#3829)
            _keep_written(runs, number, events, RUNNING if self._closing else CANCELLED)
            _keep_weights_after_cancel(predictor.public, events, tmp)
            raise  # the job ends canceled too, so Activity does not list it as done (#3098)
        except ModelNotFound as exc:
            runs.update(
                number,
                status=FAILED,
                error="This model was deleted.",
                error_code="preannotation_model_deleted",
                finished=now(),
                phase="",
            )
            raise RecordedFailure from exc
        except FileNotFoundError as exc:
            message = "A file of this model is missing (best.pt): save the training run as a model again."
            runs.update(
                number,
                status=FAILED,
                error=message,
                error_code="export_weights_missing",
                finished=now(),
                phase="",
            )
            raise RecordedFailure from exc
        except Exception as exc:  # noqa: BLE001 - shown to the person
            error = str(exc) or type(exc).__name__
            _keep_written(
                runs, number, events, FAILED, error, getattr(exc, "code", ""), getattr(exc, "params", {})
            )
            raise RecordedFailure from exc
        finally:
            with self._lock:
                self._pre_jobs.pop((project_id, number), None)
            if tmp is not None:
                self._record_downloads(lambda **f: runs.update(number, **f), tmp)

    @staticmethod
    def _preannotate_targets(
        project_dir: Path, run: dict[str, Any], predictor: Predictor
    ) -> tuple[list[str], dict[str, Any], Any, str]:
        """The images a pre-annotation run still has to look at, and the settings it goes with.

        Args:
            project_dir: folder of the project.
            run: the stored run.
            predictor: the model checked for this project.

        Returns:
            The image ids left to predict, the resolved options, the classes kept (None for all) and the
            signature of the model with these settings.

        Raises:
            RunnerError: every image was already predicted with these settings, or none needs it; a
                continued run gets no image instead, and ends done (#4523).
        """
        image_ids = preannotate.targets(
            project_dir,
            None if run["task"] is None else int(run["task"]),
            str(run["scope"]),
            run.get("job"),
            run.get("images"),
        )
        # a run stored before the settings existed has only its threshold: the defaults for the rest
        stored = run.get("options")
        options = preannotate_options.resolve(
            predictor.kind, stored if stored is not None else {"confidence": float(run["threshold"])}
        )
        keep = run.get("classes")
        # a run started again goes on where it stopped: images this model already predicted with these
        # settings are skipped (#1810)
        sig = marks.signature(int(run["model"]), options, keep, run.get("prompts"))
        annotations = load_annotations_readonly(project_dir)
        known = len(image_ids)
        image_ids = marks.remaining(project_dir, image_ids, sig, annotations.images if annotations else {})
        if not image_ids and run.get("resumes"):  # it stopped after its last chunk: nothing is left
            return [], options, keep, sig
        if not image_ids and known:
            raise RunnerError(
                "This model already looked at every image of this choice with these settings.",
                "preannotation_already_done",
            )
        if not image_ids:
            raise RunnerError(
                "No image of this task needs pre-annotation now.", "preannotation_nothing_to_do"
            )
        return image_ids, options, keep, sig

    def predictor(self, project_id: int, model_number: int, checking: bool = False) -> Predictor:
        """A saved model of a project, checked for making predictions on the project's images now.

        Args:
            project_id: id of the project.
            model_number: number of the saved model.
            checking: for the check run of an own model (#728): it may have no kind of task, mapping or
                successful check yet.

        Returns:
            The model, its kind of task and the classes of the model the project no longer has.

        Raises:
            ModelNotFound: unknown model.
            RunnerError: a public model gone from the catalog, an unknown model, a kind not supported,
                a model whose labels do not fit the project, no class in common or another skeleton, or an
                own model that is not ready (see ``own_models.blocker``).
        """
        project_dir = self._project_dir(project_id)
        models = ModelStore(project_dir)
        card = models.get(model_number)
        folder = models.path(model_number)
        if card.get("source") == "own":
            return self._own_predictor(project_id, card, folder, checking)
        public = get_public(str(card.get("public") or "")) if card.get("source") == "public" else None
        if card.get("source") == "public" and public is None:
            raise RunnerError("This public model is no longer in the catalog.", "preannotation_public_gone")
        model = None if public else get_model(card["model"])
        if public is None and model is None:
            raise RunnerError(f"Unknown model '{card['model']}'.", "model_unknown", {"model": card["model"]})
        kind = public.task_kind if public else model.task_kind  # type: ignore[union-attr]
        if model is not None and kind not in preannotate.KINDS:
            raise RunnerError(
                f"Pre-annotation with {kind} models {NOT_SUPPORTED}.", "preannotation_kind_unsupported"
            )
        project = self._project(project_id)
        if not preannotate.fits(kind, project.task):
            raise RunnerError(
                f"This model makes {kind} labels, but the project is now {project.task.value}.",
                "preannotation_kind_mismatch",
                {"kind": kind, "task": project.task.value},
            )
        if public is not None and public.open_vocabulary and not project.classes:
            raise RunnerError(
                "The project has no class for this open-vocabulary model to look for.",
                "preannotation_no_classes",
            )
        model_classes = list(card.get("classes") or [])
        removed = [c for c in model_classes if c not in project.classes]
        if model_classes and len(removed) == len(model_classes):
            raise RunnerError(
                f"None of the classes of this model is in the project (any more): {', '.join(removed[:5])}.",
                "preannotation_no_shared_classes",
                {"classes": ", ".join(removed[:5])},
            )
        expected_points, have_points = card.get("num_keypoints"), preannotate.project_keypoints(project_dir)
        if kind == "keypoints" and expected_points and have_points and expected_points != have_points:
            raise RunnerError(
                f"This model finds {expected_points} keypoints per object, but the labels of the "
                f"project have {have_points}: use a model trained on this skeleton.",
                "preannotation_keypoints_mismatch",
                {"expected": expected_points, "have": have_points},
            )
        packages = public.packages if public else model.packages  # type: ignore[union-attr]
        return Predictor(card, folder, public, model, kind, project, removed, tuple(packages))

    def _own_predictor(
        self, project_id: int, card: dict[str, Any], folder: Path, checking: bool
    ) -> Predictor:
        """An own model (#728), checked for predicting on the project's images.

        Args:
            project_id: id of the project.
            card: the model's card.
            folder: the model's folder.
            checking: for its check run (see :meth:`predictor`).

        Returns:
            The model, its card filled with what its files told (``own_models.effective``).

        Raises:
            RunnerError: not ready to pre-annotate (outside a check), a kind of task that does not fit the
                project (``own_model_obb_project`` for oriented boxes outside a segmentation project), or no
                class of its mapping left in the project.
        """
        reason = "" if checking else blocker(card)
        if reason:
            raise RunnerError(
                f"This own model is not ready to pre-annotate ({reason}): check it first.",
                f"preannotation_own_{reason}",
            )
        full = effective(card)
        kind = str(full.get("task_kind") or "")
        project = self._project(project_id)
        if kind == "obb" and not preannotate.fits(kind, project.task):
            raise RunnerError(
                "This model gives oriented boxes (OBB): they are written as four-point polygons, which only "
                "a segmentation project keeps.",
                "own_model_obb_project",
            )
        if kind and not preannotate.fits(kind, project.task):
            raise RunnerError(
                f"This model makes {kind} labels, but the project is now {project.task.value}.",
                "preannotation_kind_mismatch",
                {"kind": kind, "task": project.task.value},
            )
        removed = [] if checking else [c for c in full.get("classes") or [] if c not in project.classes]
        if full.get("classes") and len(removed) == len(full["classes"]):
            raise RunnerError(
                f"None of the classes of this model is in the project (any more): {', '.join(removed[:5])}.",
                "preannotation_no_shared_classes",
                {"classes": ", ".join(removed[:5])},
            )
        model = get_model(str(full.get("model") or "")) if full.get("format") == "checkpoint" else None
        return Predictor(full, folder, None, model, kind, project, removed, own_packages(full), checking)

    def prediction_spec(
        self,
        predictor: Predictor,
        items: list[dict[str, str]],
        options: dict[str, Any],
        keep: Any,
        device: str,
        prompts: dict[str, list[str]] | None = None,
    ) -> dict[str, Any]:
        """What the prediction worker (``predict.py``) reads.

        Args:
            predictor: the checked model (:meth:`predictor`).
            items: ``[{"id", "path"}]`` of the images to predict.
            options: inference settings (``preannotate_options.resolve``; ``confidence`` is the threshold,
                absent for a regression model).
            keep: the classes to keep (None: every class; regression: the targets).
            device: ``auto``, ``cpu``, ``cuda:N`` or ``mps``.
            prompts: the texts an open-vocabulary model looks for, per class (recorded by the run; a class
                without texts is looked for by its name).

        Returns:
            The spec (``spec.json``); the ``public`` part of an open-vocabulary model (#625) has the
            ``queries`` (the texts to look for: the names of the project's classes to keep, or their texts)
            and ``query_classes`` (the class of each text, which its objects are written with); that of a
            public classification or semantic segmentation network (#728) has the ``build`` the
            classification or segmentation worker reads (``PublicModel.build``).
        """
        card = predictor.card
        spec: dict[str, Any] = {
            "task": predictor.kind,
            "classes": list(card.get("classes") or []),
            "threshold": float(options.get("confidence", 0.0)),  # a regression model has no confidence
            "options": options,
            "keep": keep,
            "model": f"m{card['number']}",
            "items": items,
            "device": device,
        }
        if predictor.kind == "keypoints":  # a flip test-time augmentation swaps left and right points (#325)
            schema = predictor.project.keypoint_schema()
            spec["flip_pairs"] = preannotate_options.flip_pairs(schema, card.get("num_keypoints"))
        if card.get("source") == "own":
            spec["own"] = self._own_spec(predictor)
        elif predictor.public is not None:
            spec["public"] = {
                "builder": predictor.public.builder,
                "categories": list(predictor.public.categories),
                "mapping": dict(card.get("mapping") or {}),
                "task": predictor.public.task_kind,
            }
            build = predictor.public.build()  # a network of the catalog with its published weights (#728)
            if build:
                spec["public"]["build"] = build
            if predictor.public.open_vocabulary:  # the classes to look for, by name or by their texts (#625)
                pairs = [
                    (text, c)
                    for c in predictor.project.classes
                    if keep is None or c in keep
                    for text in (prompts or {}).get(c) or [c]
                ]
                spec["public"]["queries"] = [text for text, _ in pairs]
                spec["public"]["query_classes"] = [c for _, c in pairs]
        elif predictor.model is not None and predictor.model.family == "ultralytics":
            spec["own"] = self._yolo_spec(predictor)
        else:
            model = predictor.model
            assert model is not None
            config = RunConfig.from_yaml((predictor.folder / RUN_CONFIG_FILE).read_text(encoding="utf-8"))
            spec["checkpoint"] = str((predictor.folder / "best.pt").resolve())
            spec["worker"] = self._scripts(model.task_kind).stem
            spec["build"] = {
                "model": model.library_name,
                "family": model.family,
                "classes": list(card.get("classes") or []),
                "params": config.effective_params(model),
                "start": config.start,
            }
        return spec

    @staticmethod
    def _yolo_spec(predictor: Predictor) -> dict[str, Any]:
        """The ``own`` part of the spec of a YOLO model trained here.

        Its ``best.pt`` is an Ultralytics file, run by the engine of an uploaded YOLO model
        (``workers/own_model.py``) with the resize policy it was trained with (``stretch`` by default).

        Args:
            predictor: the checked model.

        Returns:
            Its format, file and kind; the network names its classes, each kept as itself while the project
            still has it.
        """
        return {
            "format": "ultralytics",
            "path": str((predictor.folder / "best.pt").resolve()),
            "hub": None,
            "task": predictor.kind,
            "categories": [],
            "input": {**input_defaults("ultralytics"), "resize": predictor.card.get("resize") or "letterbox"},
            "num_keypoints": predictor.card.get("num_keypoints"),
            "mapping": {c: c for c in predictor.card.get("classes") or [] if c not in predictor.removed},
        }

    def _own_spec(self, predictor: Predictor) -> dict[str, Any]:
        """The ``own`` part of the prediction spec of an own model (see ``workers/own_model.py``).

        Args:
            predictor: the checked own model (its card already filled by ``own_models.effective``).

        Returns:
            Its format, file or Hub id, settings and mapping (``None`` while it is checked); a checkpoint of a
            known architecture also has the ``worker`` and ``build`` that rebuild the network.
        """
        card = predictor.card
        name = card.get("file")
        own: dict[str, Any] = {
            "format": card["format"],
            "path": str((predictor.folder / name).resolve()) if name else None,
            "hub": card.get("hub"),
            "task": predictor.kind,
            "categories": list(card.get("categories") or []),
            "input": dict(card.get("input") or {}),
            "num_keypoints": card.get("num_keypoints"),
            "mapping": None if predictor.checking else dict(card.get("mapping") or {}),
        }
        model = predictor.model
        if model is not None and model.task_kind == predictor.kind:
            params = {p.name: p.default for p in model.param_specs()}
            params["image_size"] = int(own["input"].get("size") or model.image_size)
            own["worker"] = self._scripts(model.task_kind).stem
            own["build"] = {
                "model": model.library_name,
                "family": model.family,
                "params": params,
                "start": "scratch",
            }
        return own

    def predict(
        self,
        project_id: int,
        predictor: Predictor,
        items: list[dict[str, str]],
        options: dict[str, Any],
        device: str,
        progress: Progress,
        events: Callable[[dict[str, Any]], None],
        log_file: Path,
        tell: Callable[[str], None],
        logits: bool = False,
        worker: str = "predict",
    ) -> None:
        """Run a saved model on images in the training environment (label checks, #612; inside a job).

        Args:
            project_id: id of the project.
            predictor: the checked model (:meth:`predictor`).
            items: ``[{"id", "path"}]`` of the images.
            options: inference settings (``confidence`` is the lowest score kept).
            device: ``auto``, ``cpu``, ``cuda:N`` or ``mps``.
            progress: progress handle of the job (checked for cancellation; its process is killed).
            events: receives every JSON event of the worker (``prediction``, ``skipped``, ``progress``).
            log_file: file that receives the worker's output.
            tell: shows what the environment set-up is doing.
            logits: a classification model also sends its raw outputs (``logits`` of each prediction).
            worker: the name the process is known by, which :meth:`cancel_tool` kills: each kind of job has
                its own, so canceling one never stops another job's worker.
        """
        self.environment.ensure([*predictor.packages, *EXTRA_PACKAGES], progress.check, tell)
        progress.check()
        self.tmp_root.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix=f"q{project_id}-", dir=self.tmp_root))
        try:
            spec = {**self.prediction_spec(predictor, items, options, None, device), "logits": logits}
            spec_file = tmp / RUN_SPEC_FILE
            spec_file.write_text(json.dumps(spec), encoding="utf-8")
            script = self._scripts(predictor.kind or "classification").parent / PREDICT_SCRIPT.name
            cmd = [str(self.environment.python()), str(script), str(spec_file)]
            log_file.parent.mkdir(parents=True, exist_ok=True)
            self._run_export(project_id, 0, worker, cmd, tmp, log_file, progress, events, "prediction")
        finally:
            remove_tree(tmp)
