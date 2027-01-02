"""The training runner: the global queue of jobs and the process of each run."""

from __future__ import annotations

import json
import logging
import subprocess
import threading
import time
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from activelabel import __version__
from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING, UNFINISHED
from activelabel.core.storage import RUN_LOG_FILE, RUN_SPEC_FILE, TRAINING_DIR, now, write_text
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.jobs.history import JobHistory
from activelabel.jobs.jobs import Cancelled, Job, JobFunction, JobManager, Progress
from activelabel.jobs.scheduler import Scheduler, device_lane
from activelabel.training.environment.processes import (
    EXTRA_PACKAGES,
    RunConflict,
    RunnerError,
    short_tmp,
    worker_key,
    worker_script,
)
from activelabel.training.environment.setup import TrainingEnvironment
from activelabel.training.environment.shell import kill_tree
from activelabel.training.inference import tiling
from activelabel.training.inference.export import ModelExports
from activelabel.training.inference.prediction import Predictions
from activelabel.training.models.store import ModelNotFound
from activelabel.training.runs.auto_resume import restart_note
from activelabel.training.runs.children import ChildRuns
from activelabel.training.runs.quality import quality_alerts
from activelabel.training.runs.ranking import EpochClock, Target, finished_or_gone, report_step, run_models
from activelabel.training.runs.recovery import Recovery
from activelabel.training.runs.spec import build_spec, environment_text, recorded_packages, val_image_count
from activelabel.training.runs.store import ENVIRONMENT_FILE, RunNotFound, RunStore
from activelabel.training.runs.worker_run import failure_fields

LOG = logging.getLogger(__name__)


class TrainingRunner(Recovery, ChildRuns, ModelExports, Predictions):
    """Training runs, pre-annotations and exports of every project; each waits for its device in the queue."""

    def __init__(
        self,
        workspace: Path,
        project_dir: Callable[[int], Path],
        project_ids: Callable[[], list[int]] | None = None,
        project: Callable[[int], Any] | None = None,
        environment: TrainingEnvironment | None = None,
        scripts: Callable[[str], Path] = worker_script,
        poll: float = 0.2,
        scheduler: Scheduler | None = None,
        lane: Callable[[str], str] | None = None,
        history: JobHistory | None = None,
    ) -> None:
        """Create the runner; nothing runs until a run is queued.

        Args:
            workspace: folder of the app's data (temporary folders go to ``training/tmp`` inside it).
            project_dir: function that gives the folder of a project by id.
            project_ids: function that lists the project ids (used by ``recover``); none by default.
            project: function that gives a project by id; by default it is read from its folder.
            environment: training environment; by default one inside ``workspace``.
            scripts: function that gives the worker script of a kind of task (or of a family with its own).
            poll: seconds to wait for a line of output before checking for cancellation.
            scheduler: the app's global queue (shared with the other activities); by default one of its own.
            lane: function that gives the queue lane of a device choice; by default ``auto`` is the first
                NVIDIA GPU, else the Apple GPU, else the CPU (looked up once, when first needed).
            history: where every job of the runner that ends is recorded (the Activity reads it).
        """
        self.workspace = Path(workspace)
        self._project_dir = project_dir
        self._project_ids = project_ids or (lambda: [])
        self._project_lookup = project
        self.environment = environment or TrainingEnvironment(self.workspace)
        self._scripts = scripts
        self._poll = poll
        self.tmp_root = self.workspace / TRAINING_DIR / "tmp"
        self._jobs = JobManager(scheduler=scheduler, history=history)
        self._lane = lane or self._auto_lane
        self._gpus: tuple[int, bool] | None = None
        self._closing = False
        self._lock = threading.RLock()
        self._waiting: list[tuple[int, int]] = []
        self._job_ids: dict[tuple[int, int], str] = {}
        self._procs: dict[tuple[int, int], subprocess.Popen[str]] = {}
        self._tmp: dict[tuple[int, int], Path] = {}
        self._export_procs: dict[tuple[int, int, str], subprocess.Popen[str]] = {}
        self._pre_jobs: dict[tuple[int, int], str] = {}
        self._tool_cancels: dict[str, Callable[[], Any]] = {}  # job id -> how the tool's owner cancels it

    @property
    def scheduler(self) -> Scheduler:
        """The queue the runner's jobs wait in.

        Returns:
            The scheduler (the app's global one when it was given).
        """
        return self._jobs.scheduler

    def _auto_lane(self, device: str) -> str:
        """Queue lane of a device choice, looking for GPUs once (only when ``auto`` is first met).

        Args:
            device: ``auto``, ``cpu``, ``cuda:N`` or ``mps``.

        Returns:
            The lane (:func:`activelabel.jobs.scheduler.device_lane`).
        """
        if device not in ("", "auto"):
            return device
        if self._gpus is None:
            self._gpus = (self.environment.gpu_count(), self.environment.mps_hint())
        return device_lane(device, *self._gpus)

    # -- public ------------------------------------------------------------

    def store(self, project_id: int) -> RunStore:
        """Runs of a project.

        Args:
            project_id: id of the project.

        Returns:
            The run store of the project.
        """
        return RunStore(self._project_dir(project_id))

    def enqueue(self, project_id: int, number: int) -> None:
        """Queue a stored run; it starts when no other run is running.

        Args:
            project_id: id of the project.
            number: number of the stored run.
        """
        key = (project_id, number)
        version: int | None = None
        note: dict[str, str] = {}
        try:
            store = self.store(project_id)
            run = store.get(number)
            device = str(run.get("device_choice") or "auto")
            note = restart_note(run)  # resumed by itself after a restart: the Activity says so (#3436)
            version = store.config(number).dataset  # the queue says which data version the run trains on
        except RunNotFound:
            device = "auto"  # deleted meanwhile: the job ends at once
        with self._lock:
            self._waiting.append(key)
            job = self._jobs.submit(
                project_id,
                "training",
                lambda p: self._execute(key, p),
                {"number": number, "version": version, **note},
                device=self._lane(device),
            )
            self._job_ids[key] = job.id

    def cancel(self, project_id: int, number: int) -> dict[str, Any]:
        """Cancel a queued or running run (a running one has its process tree killed).

        Args:
            project_id: id of the project.
            number: number of the run.

        Returns:
            The run as it is after the call (a running one is waited for up to 10 seconds; one that
            was neither queued nor running is returned unchanged).

        Raises:
            RunNotFound: unknown run.
        """
        key = (project_id, number)
        store = self.store(project_id)
        with self._lock:  # the status is read with the queue, so a run that starts meanwhile is seen
            run = store.get(number)
            if run["status"] not in UNFINISHED:
                return run
            job_id = self._job_ids.get(key)
            was_waiting = key in self._waiting
            if was_waiting:
                self._waiting.remove(key)
                self._job_ids.pop(key, None)  # the job is canceled below and will never run
            proc = self._procs.get(key)
        if job_id:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)
        if run["status"] == QUEUED and (was_waiting or not job_id):
            run = store.update(number, status=CANCELLED, finished=now(), queue_position=None, phase="")
        elif run["status"] == RUNNING:
            deadline = time.monotonic() + 10
            while run["status"] == RUNNING and time.monotonic() < deadline:
                time.sleep(0.05)
                run = store.get(number)
        return run

    def pause(self, project_id: int, number: int) -> dict[str, Any]:
        """Pause a running run (#3435): its process stops now and the run keeps its last checkpoint.

        The run ends ``cancelled`` with ``paused`` set, and its job too, so the screens say Paused and offer
        Resume, which goes on after the last epoch it finished (``last.pt``: weights, optimizer and random
        state); the epoch in progress is trained again. A run paused before its first epoch ended starts again
        from the beginning when it resumes.

        Args:
            project_id: id of the project.
            number: number of the run.

        Returns:
            The run as it is after the call (see :meth:`cancel`).

        Raises:
            RunNotFound: unknown run.
            RunConflict: ``run_not_pausable`` for a run that is not running, or a grid or all-folds run.
        """
        store = self.store(project_id)
        if store.get(number)["status"] != RUNNING or store.config(number).is_composite():
            raise RunConflict("Only a running single run can be paused.", "run_not_pausable")
        store.update(number, paused=True)
        with self._lock:
            job_id = self._job_ids.get((project_id, number))
        self.tag_paused(job_id)
        return self.cancel(project_id, number)

    def enqueue_tool(
        self,
        project_id: int,
        kind: str,
        function: JobFunction,
        params: dict[str, Any] | None = None,
        device: str = "auto",
        on_cancel: Callable[[], Any] | None = None,
    ) -> str:
        """Queue other heavy work (such as the embeddings of the similarity map) in the global queue.

        It waits in the lane of its device like the training runs, exports and pre-annotations, so two heavy
        jobs never run together on one device.

        Args:
            project_id: id of the project.
            kind: what the job does (listed with it).
            function: the work; receives the job's progress handle.
            params: what the job is about.
            device: where the work computes (``auto``, ``cpu``, ``cuda:N`` or ``mps``): its lane.
            on_cancel: how the owner of the job cancels it (records it and stops its worker); the global
                queue's cancel button calls it (:meth:`cancel_job`). Without it the job is only asked to stop.

        Returns:
            The id of the queued job.
        """
        job_id = self._jobs.submit(project_id, kind, function, params, device=self._lane(device)).id
        with self._lock:
            for old in [k for k in self._tool_cancels if finished_or_gone(self.tool_job(k))]:
                del self._tool_cancels[old]  # finished (or dropped from the job list) tools need no cancel
            if on_cancel is not None:
                self._tool_cancels[job_id] = on_cancel
        return job_id

    def tool_job(self, job_id: str) -> Job | None:
        """A job queued with :meth:`enqueue_tool`.

        Args:
            job_id: id of the job.

        Returns:
            The job, or None when this runner does not know it (for example after a restart).
        """
        try:
            return self._jobs.get(job_id)
        except KeyError:
            return None

    def jobs(self) -> list[Job]:
        """Every job of the runner still in memory (runs, pre-annotations, exports and tools), newest first.

        Returns:
            The jobs.
        """
        return self._jobs.list()

    def forget_finished(self, match: Callable[[dict[str, Any]], bool]) -> list[str]:
        """Remove finished jobs of the runner from memory (the Activity's Clear finished processes).

        Args:
            match: Tells, for a finished job (as JSON-ready data), whether it goes.

        Returns:
            The ids of the jobs removed.
        """
        return self._jobs.forget(match)

    def cancel_tool(self, project_id: int, job_id: str, name: str) -> None:
        """Cancel a job queued with :meth:`enqueue_tool` and stop its worker process.

        Args:
            project_id: id of the project.
            job_id: id of the job.
            name: name the job gave its worker process (see :meth:`run_worker`).
        """
        with self._lock:
            proc = self._export_procs.get((project_id, 0, name))
        if self.tool_job(job_id) is not None:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)

    def run_worker(
        self,
        project_id: int,
        name: str,
        spec: dict[str, Any],
        tmp: Path,
        log_file: Path,
        progress: Progress,
        on_event: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any]:
        """Run the worker script ``<name>.py`` (a file of ``training/workers``) in the training environment.

        Args:
            project_id: id of the project.
            name: file name of the worker without ``.py``; also the key used to cancel it.
            spec: what the worker reads (written to ``tmp/spec.json``).
            tmp: temporary folder of the job (working directory and download cache).
            log_file: file that receives the process output.
            progress: progress handle of the job (checked for cancellation).
            on_event: function that receives every JSON event of the process.

        Returns:
            The ``results`` of the worker's ``done`` event.
        """
        spec_file = tmp / RUN_SPEC_FILE
        spec_file.write_text(json.dumps(spec), encoding="utf-8")
        script = self.worker_script(name)
        cmd = [str(self.environment.python()), str(script), str(spec_file)]
        log_file.parent.mkdir(parents=True, exist_ok=True)
        return self._run_export(project_id, 0, name, cmd, tmp, log_file, progress, on_event, name)

    def worker_script(self, name: str) -> Path:
        """The file of a worker script of ``training/workers``.

        Args:
            name: file name of the worker without ``.py``.

        Returns:
            Its path (beside the training scripts).
        """
        return self._scripts("classification").parent / f"{name}.py"

    def has_active(self, project_id: int) -> bool:
        """Whether a job of the project is queued or running.

        Every kind counts: training runs, ONNX exports and pre-annotations, and the tool jobs (curation
        analyses, masks from boxes...).

        Args:
            project_id: id of the project.

        Returns:
            ``True`` when the project has an active job.
        """
        return bool(self._jobs.active(project_id))

    def cancel_job(self, job_id: str) -> bool:
        """Cancel one of the runner's jobs by its id (the global queue's cancel button).

        Every kind is canceled as from its own page: a training run, a pre-annotation or a tool queued with
        ``on_cancel`` (the similarity map...) has its process killed and its state updated, and an export is
        recorded canceled on its model card (a running one stops at its next check).

        Args:
            job_id: id of the job.

        Returns:
            True when the job is the runner's; False when the runner does not know it.
        """
        try:
            job = self._jobs.get(job_id)
        except KeyError:
            return False
        number = int(job.params.get("number", 0))
        with self._lock:
            on_cancel = self._tool_cancels.pop(job_id, None)
        if job.kind == "training":
            self.cancel(job.project_id, number)
        elif job.kind == "preannotate":
            self.cancel_preannotation(job.project_id, number)
        elif job.kind == "export":
            self._cancel_export_card(job, number)
        elif on_cancel is not None:
            on_cancel()  # a tool (the similarity map...): its owner kills the worker and records it
        else:
            self._jobs.cancel(job_id)
        return True

    def _cancel_export_card(self, job: Job, number: int) -> None:
        """Cancel an export through its model card, so the card says canceled (see :meth:`cancel_export`).

        Args:
            job: the export's job.
            number: number of the saved model; when its card is gone the job is only asked to stop.
        """
        try:
            self.cancel_export(job.project_id, number, str(job.params.get("format", "")))
        except ModelNotFound:
            self._jobs.cancel(job.id)

    def shutdown(self) -> None:
        """Stop the running processes and the queue.

        What was running stays running in its store, as after a crash: the next start goes on with it or
        records it interrupted (:meth:`~activelabel.training.runs.recovery.Recovery.recover`, #3829).
        """
        self._closing = True
        self._jobs.shutdown()
        with self._lock:
            procs = [*self._procs.values(), *self._export_procs.values()]
        for proc in procs:
            kill_tree(proc)

    # -- one run -----------------------------------------------------------

    def queue_positions(self, project_id: int) -> dict[int, int]:
        """Place in the queue of every waiting run of a project, counted inside the run's device lane.

        Kept in memory, not in ``run.json``: a change of the queue (canceling many runs) wrote every waiting
        run again, one file each, under the lock of the queue.

        Args:
            project_id: id of the project.

        Returns:
            The place (from 1) by run number; a run that does not wait is left out.
        """
        with self._lock:
            jobs = {key[1]: self._job_ids.get(key) for key in self._waiting if key[0] == project_id}
        places = self._jobs.scheduler.positions()
        return {number: places[job] for number, job in jobs.items() if job and job in places}

    def _execute(self, key: tuple[int, int], progress: Progress) -> None:
        """Job of a training run: mark it running, call ``_run`` and record done, canceled or failed.

        A run deleted or canceled while waiting is skipped. The process and temporary folder are
        always released.

        Args:
            key: ``(project_id, run number)``.
            progress: progress handle of the job.

        Raises:
            Cancelled: the app is closing; the run is left running for the next start (#3829).
        """
        project_id, number = key
        store = self.store(project_id)
        with self._lock:
            if key in self._waiting:
                self._waiting.remove(key)
            job_id = self._job_ids.get(key)  # this job's: a resume during its end queues another (#4525)
        try:
            waiting = store.get(number)["status"] == QUEUED
        except RunNotFound:
            waiting = False
        if not waiting:  # deleted, or canceled while waiting
            self._forget_job(key, job_id)
            return
        store.update(number, status=RUNNING, started=now(), queue_position=None, phase="environment")
        try:
            self._run(key, store, progress)
        except Cancelled:
            if self._closing:  # it stays running, as after a crash, for the next start (#3829)
                raise  # its job ends canceled and stays out of the history (JobManager)
            store.update(number, status=CANCELLED, phase="", **self._end_times(store, number))
        except Exception as exc:  # noqa: BLE001 - shown to the person
            ended = self._end_times(store, number)
            store.update(number, status=FAILED, phase="", **ended, **failure_fields(exc))
        else:
            alerts = quality_alerts(
                store.results(number),
                store.metrics(number),
                val_image_count(self._project_dir(project_id), store, number),
            )
            store.update(number, status=DONE, finished=now(), phase="", alerts=alerts)
            # a finished run is not resumed: only its best weights stay (#1775)
            store.drop_checkpoints(number)
        finally:
            with self._lock:
                self._procs.pop(key, None)
                tmp = self._tmp.pop(key, None)
            self._forget_job(key, job_id)
            if tmp is not None:
                self._record_downloads(lambda **f: store.update(number, **f), tmp)

    def _forget_job(self, key: tuple[int, int], job_id: str | None) -> None:
        """Stop following a run's job, unless a resume has queued another job for the run meanwhile.

        Args:
            key: ``(project_id, run number)``.
            job_id: the job that ends.
        """
        with self._lock:
            if self._job_ids.get(key) == job_id:
                self._job_ids.pop(key, None)

    @staticmethod
    def _end_times(store: RunStore, number: int) -> dict[str, Any]:
        """The times of a run that stops: a run still installing its environment did not train (#4525).

        Args:
            store: runs of the project.
            number: number of the run.

        Returns:
            ``finished``, and ``started`` None when it stopped before training (its duration keeps only what
            it trained before a resume).
        """
        stopped_early = store.get(number).get("phase") == "environment"
        return {"finished": now(), **({"started": None} if stopped_early else {})}

    def _run(self, key: tuple[int, int], store: RunStore, progress: Progress) -> None:
        """Prepare the environment and the temporary folder, then train (one training or the children).

        Args:
            key: ``(project_id, run number)``.
            store: runs of the project.
            progress: progress handle of the job.

        Raises:
            RunnerError: unknown or not yet supported model, or the dataset version was deleted.
        LicenceNotAccepted: the model's package needs a license the person has not accepted (``ensure``).
        """
        project_id, number = key
        run_dir = store.path(number)
        config = store.config(number)
        models = run_models(config)
        model = models[config.model]
        scripts = {i: self._scripts(worker_key(m)) for i, m in models.items()}  # an unsupported one fails now
        script = scripts[config.model]

        env = self.environment
        packages = [p for m in models.values() for p in m.packages]  # every model of a grid: one install
        installed = env.ensure(
            list(dict.fromkeys([*packages, *EXTRA_PACKAGES])),
            progress.check,
            partial(report_step, store, number, progress),
        )
        progress.check()

        # the duration of a training counts the training, not the install of the environment before it (#1097)
        first = store.update(number, phase="preparing", message="", started=now()).get("first_started")
        if first:  # a resumed training: the Activity says when the training began, not this job (#4616)
            progress.tag(run_started=first)
        tmp = short_tmp(self.tmp_root, f"r{number}")
        with self._lock:
            self._tmp[key] = tmp
        project_dir = self._project_dir(project_id)
        try:
            version = DatasetStore(project_dir).read(config.dataset)
        except DatasetNotFound:
            raise RunnerError("The data split version of this run was deleted.") from None
        write_text(run_dir / ENVIRONMENT_FILE, environment_text(installed))
        before = store.get(number)
        store.update(
            number,
            device=env.device_info(),
            packages=recorded_packages(installed),
            activelabel_version=__version__,
            # a resumed run keeps the epochs it had done, never a passing 0 (#4617)
            epoch=int(before.get("checkpoint_epoch") or 0) if before.get("resume") else 0,
            classes=list(version.get("classes") or []),
        )
        python = str(env.python())
        device = str(store.get(number).get("device_choice") or "auto")
        if config.is_composite():
            commands = {i: [python, str(path)] for i, path in scripts.items()}
            self._run_children(key, store, progress, config, models, version, commands, tmp, device)
            return
        spec = build_spec(project_dir, config, model, run_dir, version, device)
        run = store.get(number)
        if run.get("resume"):
            if spec["digest"] != run.get("digest"):
                raise RunnerError(
                    "The configuration or the data of this run changed since it stopped: start a new run.",
                    "resume_config_changed",
                )
            spec["resume"] = True
        store.update(number, resume=False, digest=spec["digest"])
        spec = tiling.cut(spec, tmp / "tiles", progress.check)  # tiles of large photos (#331), when asked
        spec_file = tmp / RUN_SPEC_FILE
        spec_file.write_text(json.dumps(spec), encoding="utf-8")
        store.update(
            number,
            epochs=spec["params"]["epochs"],
            augmentations=spec["augmentations"],
            resize=spec["params"]["resize"],
            **({"tiling": spec["tiling"]} if "tiling" in spec else {}),
        )
        progress.check()
        store.update(number, phase="training")
        clock = EpochClock(int(spec["params"]["epochs"]))
        clock.report(progress)
        target = Target(run_dir, run_dir / RUN_LOG_FILE, lambda **f: store.update(number, **f), clock)
        self._train(key, target, progress, [python, str(script), str(spec_file)], tmp, spec)
