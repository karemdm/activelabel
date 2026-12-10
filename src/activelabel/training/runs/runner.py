"""The training runner: the global queue of jobs and the process of each run."""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import threading
import time
from collections.abc import Callable, Mapping
from functools import partial
from pathlib import Path
from typing import IO, Any

from activelabel import __version__
from activelabel.core.errors import CodedError
from activelabel.core.storage import now, write_json
from activelabel.datasets.store import DatasetNotFound, DatasetStore
from activelabel.jobs.jobs import Cancelled, Job, JobFunction, JobManager, Progress
from activelabel.jobs.scheduler import Scheduler, device_lane
from activelabel.preannotate import run as preannotate
from activelabel.training.catalog.types import ModelSpec
from activelabel.training.environment import orphans
from activelabel.training.environment.processes import (
    EXTRA_PACKAGES,
    PROGRESS_EVERY,
    RunnerError,
    short_tmp,
    worker_key,
    worker_script,
)
from activelabel.training.environment.setup import TrainingEnvError, TrainingEnvironment
from activelabel.training.environment.shell import kill_tree, remove_tree
from activelabel.training.inference import tiling
from activelabel.training.inference.export import ModelExports
from activelabel.training.inference.prediction import Predictions
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.quality import quality_alerts
from activelabel.training.runs.ranking import (
    EpochClock,
    _describe,
    _drop_metrics_after,
    _finished_or_gone,
    _report_step,
    _Target,
    _update_child,
    child_entry,
    rank_children,
    run_models,
    saved_key,
    stops_grid,
)
from activelabel.training.runs.replicas import summarize as replica_summary
from activelabel.training.runs.spec import (
    QueueKey,
    build_spec,
    environment_text,
    recorded_packages,
    selection_key,
    val_image_count,
)
from activelabel.training.runs.store import (
    CANCELLED,
    DONE,
    ENVIRONMENT_FILE,
    FAILED,
    QUEUED,
    RUNNING,
    RunNotFound,
    RunStore,
)

LOG = logging.getLogger(__name__)
#: Function that queues again a saved job of the rest of the app (``analyze``, ``video_task``...).
Restorer = Callable[[dict[str, Any]], None]
#: Status of a child of a grid that never started because the grid stopped early (#732): not a failure.
SKIPPED = "skipped"
RESTART_CODE = "server_restarted"  # error_code of a job a restart of the server interrupted


def _interrupted_child(child: dict[str, Any], finished: str) -> dict[str, Any]:
    """A child of a composite run as it is after a restart of the server.

    One that was running failed with ``server_restarted``; one still waiting never started (``skipped``).

    Args:
        child: the child as stored.
        finished: time of the recovery.

    Returns:
        The child, changed when it was queued or running.
    """
    if child.get("status") == RUNNING:
        return {
            **child,
            "status": FAILED,
            "error": "interrupted",
            "error_code": RESTART_CODE,
            "finished": finished,
        }
    if child.get("status") == QUEUED:
        return {**child, "status": SKIPPED}
    return child


def failure_fields(exc: BaseException) -> dict[str, Any]:
    """The fields ``run.json`` keeps about a failure: the message, plus its code and params when known.

    Args:
        exc: the error that stopped the run or child.

    Returns:
        ``{"error", "error_code", "error_params"}`` (the code is "" for a failure without one).
    """
    code, params = "", {}
    if isinstance(exc, RunnerError | CodedError | TrainingEnvError):
        code, params = exc.code, exc.params
    return {"error": str(exc) or type(exc).__name__, "error_code": code, "error_params": params}


def warning_entry(event: dict[str, Any]) -> dict[str, Any]:
    """A worker ``warning`` event as kept in ``run.json``: ``{"code", "params", "message"}``.

    Args:
        event: the JSON event (``message`` and maybe ``code`` and ``params``).

    Returns:
        The entry (``code`` "" and empty ``params`` for a warning without a code).
    """
    params = event.get("params")
    return {
        "code": str(event.get("code") or ""),
        "params": dict(params) if isinstance(params, dict) else {},
        "message": str(event.get("message", "warning")),
    }


_remove_tree = remove_tree


class TrainingRunner(ModelExports, Predictions):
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
        """
        self.workspace = Path(workspace)
        self._project_dir = project_dir
        self._project_ids = project_ids or (lambda: [])
        self._project_lookup = project
        self.environment = environment or TrainingEnvironment(self.workspace)
        self._scripts = scripts
        self._poll = poll
        self.tmp_root = self.workspace / "training" / "tmp"
        self._jobs = JobManager(scheduler=scheduler)
        self._lane = lane or self._auto_lane
        self._gpus: tuple[int, bool] | None = None
        self._closing = False
        self._positions: dict[tuple[int, int], int] = {}
        self._lock = threading.RLock()  # re-entered by _write_positions when a submit changes the queue
        self._waiting: list[tuple[int, int]] = []
        self._job_ids: dict[tuple[int, int], str] = {}
        self._procs: dict[tuple[int, int], subprocess.Popen[str]] = {}
        self._tmp: dict[tuple[int, int], Path] = {}
        self._export_procs: dict[tuple[int, int, str], subprocess.Popen[str]] = {}
        self._pre_jobs: dict[tuple[int, int], str] = {}
        self._tool_cancels: dict[str, Callable[[], Any]] = {}  # job id -> how the tool's owner cancels it
        self._jobs.scheduler.listen(self._write_positions)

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
        try:
            device = str(self.store(project_id).get(number).get("device_choice") or "auto")
        except RunNotFound:
            device = "auto"  # deleted meanwhile: the job ends at once
        with self._lock:
            self._waiting.append(key)
            job = self._jobs.submit(
                project_id,
                "training",
                lambda p: self._execute(key, p),
                {"number": number},
                device=self._lane(device),
            )
            self._job_ids[key] = job.id
        self._write_positions()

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
        run = store.get(number)
        if run["status"] not in (QUEUED, RUNNING):
            return run
        with self._lock:
            job_id = self._job_ids.get(key)
            was_waiting = key in self._waiting
            if was_waiting:
                self._waiting.remove(key)
                self._job_ids.pop(key, None)  # the job is cancelled below and will never run
            proc = self._procs.get(key)
        if job_id:
            self._jobs.cancel(job_id)
        if proc is not None:
            kill_tree(proc)
        if run["status"] == QUEUED and (was_waiting or not job_id):
            with self._lock:
                self._positions.pop(key, None)
            run = store.update(number, status=CANCELLED, finished=now(), queue_position=None, phase="")
            self._write_positions()
        elif run["status"] == RUNNING:
            deadline = time.monotonic() + 10
            while run["status"] == RUNNING and time.monotonic() < deadline:
                time.sleep(0.05)
                run = store.get(number)
        return run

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
            for old in [k for k in self._tool_cancels if _finished_or_gone(self.tool_job(k))]:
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
        spec_file = tmp / "spec.json"
        spec_file.write_text(json.dumps(spec), encoding="utf-8")
        script = self._scripts("classification").parent / f"{name}.py"
        cmd = [str(self.environment.python()), str(script), str(spec_file)]
        log_file.parent.mkdir(parents=True, exist_ok=True)
        return self._run_export(project_id, 0, name, cmd, tmp, log_file, progress, on_event, name)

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

    def recover(self, others: Mapping[str, Restorer] | None = None) -> None:
        """At startup: what was waiting goes back in line in its old order; what was running was interrupted.

        The order is the one ``queue.json`` kept (:meth:`Scheduler.saved`), across projects and kinds of
        work; runs, pre-annotations and exports whose store says queued but that the file does not list (a
        lost file, an older version) follow, oldest first. Runs left running fail with ``interrupted`` and
        can be resumed (#321); pre-annotations and exports left running fail the same way and can be asked
        again. Workers still running after an abrupt stop of the server (a crash, a closed console) are
        stopped first, so a resumed run never shares its device with them (#812); then the temporary folders
        they left are removed (a folder whose worker could not be stopped is kept). A failing step is
        logged and skipped: it never stops the app from starting.

        Args:
            others: how to queue again the saved jobs of the rest of the app, by kind (``analyze``,
                ``video_task``...); saved jobs of other kinds are logged and listed as interrupted.
        """
        try:
            if self.tmp_root.exists():
                for leftover in list(self.tmp_root.iterdir()):
                    if orphans.free_folder(leftover):  # a worker left running by a crash is stopped first
                        _remove_tree(leftover)
        except OSError:
            LOG.exception("Could not clean the temporary training folder")
        try:
            project_ids = list(self._project_ids())
        except Exception:  # noqa: BLE001 - startup must go on
            LOG.exception("Could not list the projects to recover")
            return
        pending: list[QueueKey] = []
        for project_id in project_ids:
            pending.extend(self._recover_tools(project_id))
        for project_id in project_ids:
            try:
                store = self.store(project_id)
                for number in store.numbers():  # oldest first
                    try:
                        pending.extend(self._recover_run(store, project_id, store.get(number)))
                    except Exception:  # noqa: BLE001 - one broken run must not stop the others
                        LOG.exception("Could not recover run %s of project %s", number, project_id)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not recover the runs of project %s", project_id)
        restorers = dict(others or {})
        for entry in self._jobs.scheduler.saved():
            if entry.get("status") != QUEUED:
                continue
            key = saved_key(entry)
            try:
                if key is not None and key in pending:
                    pending.remove(key)
                    self._requeue(key)
                elif key is None and str(entry.get("kind")) in restorers:
                    restorers[str(entry.get("kind"))](entry)
                elif key is None:
                    LOG.warning(
                        "Saved job %s (%s) cannot be queued again; listed as interrupted",
                        entry.get("id"),
                        entry.get("kind"),
                    )
                    self._jobs.scheduler.mark_interrupted(entry)
            except Exception:  # noqa: BLE001 - one job must not stop the others
                LOG.exception("Could not queue the saved job %s again", entry.get("id"))
        for key in pending:
            try:
                self._requeue(key)
            except Exception:  # noqa: BLE001
                LOG.exception("Could not queue %s again", key)

    def _requeue(self, key: QueueKey) -> None:
        """Queue again a run, pre-annotation or export its store says is queued.

        Args:
            key: ``(kind, project id, number, format)``.
        """
        kind, project_id, number, fmt = key
        if kind == "training":
            self.enqueue(project_id, number)
        elif kind == "preannotate":
            self.enqueue_preannotation(project_id, number)
        else:
            self._submit_export(project_id, number, fmt)

    def _recover_run(self, store: RunStore, project_id: int, run: dict[str, Any]) -> list[QueueKey]:
        """Fail a run left running (and its unfinished children); report a queued one to be queued again.

        Args:
            store: runs of the project.
            project_id: id of the project.
            run: the run as stored.

        Returns:
            ``[("training", project_id, number, "")]`` when the run was queued, otherwise an empty list.
        """
        number = run["number"]
        if run["status"] == RUNNING:
            fields: dict[str, Any] = {}
            if run.get("children"):  # a composite run: its unfinished children were interrupted too
                fields["children"] = [_interrupted_child(c, now()) for c in run["children"]]
            store.update(
                number,
                status=FAILED,
                error="interrupted",
                error_code=RESTART_CODE,
                finished=now(),
                phase="",
                current=None,
                queue_position=None,
                **fields,
            )
        elif run["status"] == QUEUED:
            return [("training", project_id, number, "")]
        return []

    def _recover_tools(self, project_id: int) -> list[QueueKey]:
        """Pre-annotations and exports left running were interrupted; the queued ones are reported.

        Args:
            project_id: id of the project.

        Returns:
            The queued pre-annotations and exports, to be queued again (pre-annotations first, oldest first).
        """
        queued: list[QueueKey] = []
        try:
            pre = preannotate.PreannotationStore(self._project_dir(project_id))
            for run in sorted(pre.list(), key=lambda r: int(r["number"])):
                if run["status"] == RUNNING:
                    pre.update(
                        run["number"],
                        status=FAILED,
                        error="interrupted",
                        error_code=RESTART_CODE,
                        finished=now(),
                    )
                elif run["status"] == QUEUED:
                    queued.append(("preannotate", project_id, int(run["number"]), ""))
        except Exception:  # noqa: BLE001
            LOG.exception("Could not recover the pre-annotations of project %s", project_id)
        try:
            models = ModelStore(self._project_dir(project_id))
            for card in models.list():
                for fmt, export in (card.get("exports") or {}).items():
                    status = (export or {}).get("status")
                    if status == RUNNING:
                        models.set_export(
                            card["number"],
                            fmt,
                            status=FAILED,
                            error="interrupted",
                            error_code=RESTART_CODE,
                            finished=now(),
                        )
                    elif status == QUEUED:
                        queued.append(("export", project_id, int(card["number"]), str(fmt)))
        except Exception:  # noqa: BLE001
            LOG.exception("Could not recover the exports of project %s", project_id)
        return queued

    def cancel_job(self, job_id: str) -> bool:
        """Cancel one of the runner's jobs by its id (the global queue's cancel button).

        A training run, a pre-annotation or a tool queued with ``on_cancel`` (the similarity map) is cancelled
        as from its own page (its process is killed and its state updated); an export is asked to stop.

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
        elif on_cancel is not None:
            on_cancel()  # a tool (the similarity map...): its owner kills the worker and records it
        else:
            self._jobs.cancel(job_id)
        return True

    def shutdown(self) -> None:
        """Stop the running processes and the queue; what was running is recorded as interrupted."""
        self._closing = True
        self._jobs.shutdown()
        with self._lock:
            procs = [*self._procs.values(), *self._export_procs.values()]
        for proc in procs:
            kill_tree(proc)

    # -- one run -----------------------------------------------------------

    def _write_positions(self) -> None:
        """Write the queue position (from 1, in the run's device lane) on every run still waiting.

        Called after every change of the global queue; a run whose position did not change is not written.
        """
        with self._lock:
            waiting = [(key, self._job_ids.get(key)) for key in self._waiting]
        for key, job_id in waiting:
            position = self._jobs.scheduler.position(job_id) if job_id else None
            with self._lock:
                if position is None or self._positions.get(key) == position or key not in self._waiting:
                    continue
                self._positions[key] = position
            try:
                self.store(key[0]).update(key[1], queue_position=position)
            except (RunNotFound, KeyError):
                continue

    def _execute(self, key: tuple[int, int], progress: Progress) -> None:
        """Job of a training run: mark it running, call ``_run`` and record done, cancelled or failed.

        A run deleted or cancelled while waiting is skipped. The process and temporary folder are
        always released.

        Args:
            key: ``(project_id, run number)``.
            progress: progress handle of the job.
        """
        project_id, number = key
        store = self.store(project_id)
        with self._lock:
            if key in self._waiting:
                self._waiting.remove(key)
            self._positions.pop(key, None)
        try:
            waiting = store.get(number)["status"] == QUEUED
        except RunNotFound:
            waiting = False
        if not waiting:  # deleted, or cancelled while waiting
            with self._lock:
                self._job_ids.pop(key, None)
            return
        store.update(number, status=RUNNING, started=now(), queue_position=None, phase="environment")
        try:
            self._run(key, store, progress)
        except Cancelled:
            if self._closing:  # the app is stopping: the run was interrupted and can be resumed
                store.update(
                    number,
                    status=FAILED,
                    error="interrupted",
                    error_code=RESTART_CODE,
                    finished=now(),
                    phase="",
                )
            else:
                store.update(number, status=CANCELLED, finished=now(), phase="")
        except Exception as exc:  # noqa: BLE001 - shown to the person
            store.update(number, status=FAILED, finished=now(), phase="", **failure_fields(exc))
        else:
            alerts = quality_alerts(
                store.results(number),
                store.metrics(number),
                val_image_count(self._project_dir(project_id), store, number),
            )
            store.update(number, status=DONE, finished=now(), phase="", alerts=alerts)
        finally:
            with self._lock:
                self._procs.pop(key, None)
                self._job_ids.pop(key, None)
                tmp = self._tmp.pop(key, None)
            if tmp is not None:
                self._record_downloads(lambda **f: store.update(number, **f), tmp)

    def _run(self, key: tuple[int, int], store: RunStore, progress: Progress) -> None:
        """Prepare the environment and the temporary folder, then train (one training or the children).

        Args:
            key: ``(project_id, run number)``.
            store: runs of the project.
            progress: progress handle of the job.

        Raises:
            RunnerError: unknown or not yet supported model, or the dataset version was deleted.
        LicenceNotAccepted: the model's package needs a licence the person has not accepted (``ensure``).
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
        env.ensure(
            list(dict.fromkeys([*packages, *EXTRA_PACKAGES])),
            progress.check,
            partial(_report_step, store, number, progress),
        )
        progress.check()

        # the duration of a training counts the training, not the install of the environment before it (#1097)
        store.update(number, phase="preparing", message="", started=now())
        tmp = short_tmp(self.tmp_root, f"r{number}")
        with self._lock:
            self._tmp[key] = tmp
        project_dir = self._project_dir(project_id)
        try:
            version = DatasetStore(project_dir).read(config.dataset)
        except (DatasetNotFound, KeyError):
            raise RunnerError("The data split version of this run was deleted.") from None
        installed = env.installed()
        (run_dir / ENVIRONMENT_FILE).write_text(environment_text(installed), encoding="utf-8")
        store.update(
            number,
            device=env.device_info(),
            packages=recorded_packages(installed),
            activelabel_version=__version__,
            epoch=0,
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
        spec_file = tmp / "spec.json"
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
        target = _Target(run_dir, run_dir / "log.txt", lambda **f: store.update(number, **f), clock)
        self._train(key, target, progress, [python, str(script), str(spec_file)], tmp, spec)

    def _run_children(
        self,
        key: tuple[int, int],
        store: RunStore,
        progress: Progress,
        config: RunConfig,
        models: dict[str, ModelSpec],
        version: dict[str, Any],
        commands: dict[str, list[str]],
        tmp: Path,
        device: str = "auto",
    ) -> None:
        """Train every child of a grid or all-folds run, then rank them and keep the best weights.

        Each child has its spec (and tiles) in ``tmp/<id>``, but all of them run in ``tmp`` itself, the
        download cache of the run, so the pretrained weights are downloaded once and reused. After each
        child only the weights of the best child so far are kept, with those of the combination in progress
        (:meth:`_keep_best_weights`). A failed child
        is recorded and the others still train, unless the failure would repeat in all of them
        (:func:`stops_grid`): the children left are then ``skipped`` and the run fails with the child's
        code. A cancellation marks the remaining children cancelled and propagates. Either way the children
        that finished are ranked (a partial ranking, :meth:`_finish_partial`) first.

        Args:
            key: ``(project_id, run number)``.
            store: runs of the project.
            progress: progress handle of the job.
            config: configuration of the composite run.
            models: catalogue entry of each model the run trains, by id (several when the grid varies the
                model, #730).
            version: the dataset version.
            commands: worker command of each model without the spec file (the spec of each child is
                appended).
            tmp: temporary folder of the run.
            device: the device the run asked for.

        Raises:
            Cancelled: the job was cancelled.
            RunnerError: every child failed, or one failure stopped the grid.
        """
        project_id, number = key
        run_dir = store.path(number)
        metric = config.metric or models[config.model].default_metric()
        n_folds = len(version.get("folds") or []) if config.fold == "all" else 1
        children = config.children(len(version.get("folds") or []))
        entries = [child_entry(config, child, i, n_folds) for i, child in enumerate(children)]
        store.update(number, children=entries, trainings=len(entries), phase="training")
        planned = [int(child.effective_params(models[child.model])["epochs"]) for child in children]
        clock = EpochClock(sum(planned))
        clock.report(progress)
        log_file = run_dir / "log.txt"
        for i, child in enumerate(children):
            try:
                progress.check()
            except Cancelled:  # cancelled between two children: the rest never start
                for j in range(i, len(entries)):
                    store.update_child(number, j, status=CANCELLED, finished=now())
                self._finish_partial(store, number, metric, n_folds)
                raise
            cid = entries[i]["id"]
            child_dir = run_dir / cid
            child_dir.mkdir(parents=True, exist_ok=True)
            (child_dir / "config.yaml").write_text(child.to_yaml(), encoding="utf-8", newline="\n")
            with log_file.open("a", encoding="utf-8") as log:
                log.write(f"== {cid}: {_describe(entries[i])} ==\n")

            prepared = False
            try:
                model = models[child.model]
                spec = build_spec(self._project_dir(project_id), child, model, child_dir, version, device)
                spec_dir = tmp / cid
                spec_dir.mkdir(parents=True, exist_ok=True)
                spec = tiling.cut(spec, spec_dir / "tiles", progress.check)
                spec_file = spec_dir / "spec.json"
                spec_file.write_text(json.dumps(spec), encoding="utf-8")
                epochs = spec["params"]["epochs"]
                store.update_child(
                    number,
                    i,
                    top={
                        "current": cid,
                        "phase": "training",
                        "epoch": 0,
                        "epochs": epochs,
                        "step": None,
                        "steps": None,
                    },
                    status=RUNNING,
                    started=now(),
                    epochs=epochs,
                    augmentations=spec["augmentations"],
                    resize=spec["params"]["resize"],
                    **({"tiling": spec["tiling"]} if "tiling" in spec else {}),
                )
                target = _Target(child_dir, log_file, partial(_update_child, store, number, i), clock)
                prepared = True
                # the run's folder is the cache and working folder of every child: one download per run
                self._train(key, target, progress, [*commands[child.model], str(spec_file)], tmp, spec)
            except Cancelled:
                for j in range(i, len(entries)):
                    store.update_child(number, j, status=CANCELLED, finished=now())
                self._finish_partial(store, number, metric, n_folds)
                raise
            except Exception as exc:  # noqa: BLE001 - the other children still train, unless it stops the grid
                failure = failure_fields(exc)
                message = failure["error"]
                run = store.update_child(number, i, status=FAILED, finished=now(), **failure)
                with log_file.open("a", encoding="utf-8") as log:
                    log.write(f"{cid} failed: {message}\n")
                if stops_grid(failure, prepared, run["children"][:i]):
                    self._stop_grid(store, number, i, log_file)
                    self._finish_partial(store, number, metric, n_folds)
                    raise RunnerError(
                        f"The grid stopped at {cid}, the trainings left would fail the same way: {message}",
                        failure["error_code"],
                        failure["error_params"],
                    ) from exc
            else:
                store.update_child(number, i, status=DONE, finished=now())
            finally:
                clock.ended(planned[i])
            self._keep_best_weights(store, number, metric, n_folds)
        self._finish_children(store, number, metric, n_folds)

    @staticmethod
    def _stop_grid(store: RunStore, number: int, index: int, log_file: Path) -> None:
        """Mark the children after ``index`` as never started (``skipped``) and record where the grid stopped.

        Args:
            store: runs of the project.
            number: number of the run.
            index: position of the child whose failure stops the grid.
            log_file: the run's log.
        """
        entries = store.get(number).get("children") or []
        for j in range(index + 1, len(entries)):
            store.update_child(number, j, status=SKIPPED)
        cid = entries[index]["id"]
        store.update(number, stopped_at=cid, current=None)
        with log_file.open("a", encoding="utf-8") as log:
            log.write(f"grid stopped at {cid}: {len(entries) - index - 1} trainings not started\n")

    @staticmethod
    def _rank_so_far(
        store: RunStore, number: int, metric: str, n_folds: int
    ) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any] | None], dict[str, Any]]:
        """Rank the children of a run as they are now (:func:`rank_children`).

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.

        Returns:
            The ``children`` of ``run.json``, the results of each one (``None`` unless it is done) and the
            summary of the ranking.
        """
        entries = store.get(number).get("children") or []
        results = {
            e["id"]: (store.results(number, e["id"]) if e["status"] == DONE else None) for e in entries
        }
        return entries, results, rank_children(entries, results, metric, n_folds)

    @staticmethod
    def _drop_weights(run_dir: Path, entries: list[dict[str, Any]], keep: set[str]) -> None:
        """Delete the weights (``*.pt``) of the children not in ``keep`` (B6 of #732: up to 100 files).

        Args:
            run_dir: folder of the run.
            entries: the ``children`` of ``run.json``.
            keep: ids of the children whose weights stay.
        """
        for entry in entries:
            if entry["id"] not in keep:
                for weights in (run_dir / entry["id"]).glob("*.pt"):
                    weights.unlink(missing_ok=True)

    def _keep_best_weights(self, store: RunStore, number: int, metric: str, n_folds: int) -> None:
        """After a child: keep the weights of the best child so far and of the combination in progress.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
        """
        entries, _, summary = self._rank_so_far(store, number, metric, n_folds)
        keep = {row_id for row in summary["ranking"] if not row["closed"] for row_id in row["children"]}
        if summary["best_child"] is not None:
            keep.add(summary["best_child"])
        self._drop_weights(store.path(number), entries, keep)

    def _finish_partial(self, store: RunStore, number: int, metric: str, n_folds: int) -> None:
        """Rank the children that finished before a cancellation or an early stop and drop the other weights.

        It never raises: a failure here is logged, and the cancellation or failure of the run goes on.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
        """
        try:
            self._finish_children(store, number, metric, n_folds, partial=True)
        except Exception:  # noqa: BLE001 - the run still ends cancelled or failed
            LOG.exception("Could not rank the finished trainings of run %s", number)

    def _finish_children(
        self, store: RunStore, number: int, metric: str, n_folds: int, partial: bool = False
    ) -> None:
        """Rank the combinations; copy the best child's curves, results and weights to the run.

        Only the best child keeps weights, in the run's folder: those of every child are deleted. Replicas
        add the mean and 95 % interval of each metric over the seeds (``replicas``, #965). A
        ``partial`` ranking (a cancelled run, or a grid that stopped early) is marked ``partial`` in
        ``results.json``; only a closed combination can be its best, and it may have none.

        Args:
            store: runs of the project.
            number: number of the run.
            metric: selection metric.
            n_folds: folds per combination.
            partial: the run did not train every child.

        Raises:
            RunnerError: no child finished (not for a ``partial`` ranking).
        """
        run_dir = store.path(number)
        entries, results, summary = self._rank_so_far(store, number, metric, n_folds)
        best_id = summary["best_child"]
        if best_id is not None:
            best_dir = run_dir / best_id
            for name in ("metrics.jsonl", "best.pt", "last.pt"):
                if (best_dir / name).exists():
                    shutil.copy2(best_dir / name, run_dir / name)
        self._drop_weights(run_dir, entries, set())
        if best_id is None and not partial:
            failed = [e for e in entries if e.get("error")]
            first = failed[0] if failed else {}
            raise RunnerError(
                "Every training of this run failed" + (f": {first['error']}" if failed else "."),
                str(first.get("error_code") or ""),
                first.get("error_params"),
            )
        best_results = (results[best_id] or {}) if best_id is not None else {}
        extra: dict[str, Any] = {"partial": True} if partial else {}
        if store.config(number).mode == "replicas":
            extra["replicas"] = replica_summary(entries, results)
        write_json(run_dir / "results.json", {**best_results, **summary, "metric": metric, **extra})
        if best_id is None:
            store.update(number, current=None)
            return
        store.update(
            number,
            current=None,
            best={
                "epoch": best_results.get("best_epoch"),
                "value": summary["best_value"],
                "best_fold_value": summary["best_fold_value"],
                "fold_epoch": best_results.get("fold_epoch", "best"),  # the epoch each training kept (#980)
            },
            best_child=best_id,
        )

    def _train(
        self,
        key: tuple[int, int],
        target: _Target,
        progress: Progress,
        cmd: list[str],
        tmp: Path,
        spec: dict[str, Any],
    ) -> None:
        """Run one worker process, handle its events and write ``results.json``.

        Args:
            key: ``(project_id, run number)`` (the process is registered under it).
            target: where this training writes its files and status.
            progress: progress handle of the job.
            cmd: command line of the worker, including the spec file.
            tmp: temporary folder (working directory and download cache).
            spec: the spec given to the worker (``metric`` selects the validation key).

        Raises:
            RunnerError: the process failed, reported an error or ended without results.
        """
        run_dir = target.dir
        metric_key = selection_key(spec["metric"])
        state: dict[str, Any] = {"results": None, "error": "", "last": 0.0, "warnings": []}
        handle = partial(self._handle, target=target, progress=progress, metric_key=metric_key, state=state)
        code = self._run_process(cmd, tmp, target.log, progress, self._procs, key, handle)
        if code != 0 or state["error"]:
            raise RunnerError(
                state["error"] or f"The training process stopped with code {code}.",
                state.get("error_code", ""),
                state.get("error_params"),
            )
        if state["results"] is not None:
            write_json(run_dir / "results.json", state["results"])
            self._final_value(target, state["results"], spec["metric"])
        if not (run_dir / "results.json").exists():
            raise RunnerError("The training process ended without results.")

    @staticmethod
    def _final_value(target: _Target, results: dict[str, Any], metric: str) -> None:
        """Make the value of the training's best epoch the one the final evaluation measured (#1107).

        A worker that scores its epochs one way and evaluates the best weights another way (YOLO: Ultralytics'
        validation per epoch, the shared COCO evaluation at the end, ``map_source`` ``"coco"``) would show two
        numbers for the same weights: the list of trainings from the epochs, the results, the comparison and
        the model from the evaluation. The summary of the training takes the evaluation's.

        Args:
            target: where the training writes its status.
            results: the results of the worker.
            metric: name of the selection metric.
        """
        value = (results.get("val") or {}).get(metric)
        if results.get("map_source") == "coco" and isinstance(value, (int, float)):
            target.update(best={"epoch": results.get("best_epoch"), "value": value})

    def _handle(
        self,
        text: str,
        log: IO[str],
        target: _Target,
        progress: Progress,
        metric_key: str,
        state: dict[str, Any],
    ) -> None:
        """Handle one output line of the worker: a JSON event, or plain text that goes to the log.

        Args:
            text: the line without its line break.
            log: open log file.
            target: where this training writes its files and status.
            progress: progress handle of the job.
            metric_key: key of the selection metric in ``epoch`` events.
            state: mutable state of the process (``results``, ``error`` with ``error_code`` and
                ``error_params``, ``last`` write time, ``warnings`` as ``{code, params, message}``,
                ``setup``: what the worker reported about how it trains, kept as ``setup`` in the status).
        """
        if not text.strip():
            return
        try:
            event = json.loads(text)
            if not isinstance(event, dict):
                raise ValueError
        except ValueError:
            log.write(text + "\n")
            log.flush()
            return
        kind = event.get("event")
        if kind == "log":
            log.write(str(event.get("message", "")) + "\n")
            log.flush()
        elif kind == "warning":
            entry = warning_entry(event)
            log.write("warning: " + entry["message"] + "\n")
            log.flush()
            if entry not in state["warnings"]:
                state["warnings"].append(entry)
                target.update(warnings=[dict(w) for w in state["warnings"]])
        elif kind == "progress":
            done, total = event.get("step"), event.get("steps")
            progress.update(message=event.get("phase"))  # the job counts epochs (EpochClock), not steps
            if time.monotonic() - state["last"] >= PROGRESS_EVERY:
                state["last"] = time.monotonic()
                target.update(
                    phase=event.get("phase") or "training",
                    epoch=event.get("epoch", 0),
                    step=done,
                    steps=total,
                )
        elif kind == "epoch":
            row = {k: v for k, v in event.items() if k not in ("event", "checkpoint")}
            with (target.dir / "metrics.jsonl").open("a", encoding="utf-8", newline="\n") as f:
                f.write(json.dumps(row) + "\n")
            fields: dict[str, Any] = {"epoch": row.get("epoch", 0), "step": None, "steps": None}
            if event.get("checkpoint"):  # last.pt holds this epoch: the run can resume after it
                fields["checkpoint_epoch"] = row.get("epoch", 0)
            if row.get("best"):
                fields["best"] = {"epoch": row.get("epoch"), "value": row.get(metric_key)}
            target.update(**fields)
            target.clock.epoch(progress, int(row.get("epoch") or 0))
            log.write(text + "\n")
            log.flush()
        elif kind == "resumed":
            _drop_metrics_after(target.dir / "metrics.jsonl", int(event.get("epoch") or 0))
            target.clock.resumed(progress, int(event.get("epoch") or 0))
            log.write(f"resumed after epoch {event.get('epoch')}\n")
            log.flush()
        elif kind == "setup":
            state["setup"] = {**state.get("setup", {}), **{k: v for k, v in event.items() if k != "event"}}
            target.update(setup=dict(state["setup"]))
            log.write("setup: " + json.dumps(state["setup"]) + "\n")
            log.flush()
        elif kind == "done":
            state["results"] = event.get("results")
        elif kind == "error":
            state["error"] = str(event.get("message", "error"))
            params = event.get("params")
            state["error_code"] = str(event.get("code") or "")
            state["error_params"] = dict(params) if isinstance(params, dict) else {}
            log.write(state["error"] + "\n")
            log.flush()
