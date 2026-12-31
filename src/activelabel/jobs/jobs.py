"""Background jobs with progress and cancellation.

A job function receives a :class:`Progress`. It reports with ``progress.update(...)`` and
calls ``progress.check()`` between steps: when someone cancels the job, ``check`` raises
:class:`Cancelled` and the job stops at a safe point. Code deep inside a job that has no
:class:`Progress` at hand (the waits for CVAT, for example) calls :func:`check_cancelled` and
:func:`pause`: they read the cancel flag of the job running in the current thread.
"""

from __future__ import annotations

import builtins
import logging
import threading
import time
import traceback
import uuid
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import asdict, dataclass, field
from functools import partial
from typing import Any

from activelabel.core.constants import CANCELLED, DONE, FAILED, FINISHED, QUEUED, RUNNING
from activelabel.core.locks import KeyLockRegistry
from activelabel.core.storage import now
from activelabel.core.textcheck import message_of
from activelabel.jobs.history import JobHistory
from activelabel.jobs.scheduler import LIGHT, Limits, Scheduler
from activelabel.jobs.time_limit import TimeLimitReached
from activelabel.jobs.tool_job import JobRunning

LOG = logging.getLogger(__name__)

#: Code and text of the refusal to start an activity on a project that already has one queued or running.
BUSY = "busy"
BUSY_MESSAGE = "An activity of this project is still running: wait for it or cancel it, then try again."

#: The ``fiftyone_error`` of a result FiftyOne's database did not take (see :func:`publish_error`).
FIFTYONE_UNAVAILABLE = "fiftyone_unavailable"

#: The clock of the time limit of the jobs (#4057); a test moves it forward.
clock: Callable[[], float] = time.monotonic

#: Cancel flag of the job that runs in the current thread (None outside a job).
_CURRENT_CANCEL: ContextVar[threading.Event | None] = ContextVar("activelabel_job_cancel", default=None)


#: Kinds the application queues by itself, never at a click of the user: the image encodings SAM prepares
#: ahead of the annotator (#4067, CL #5155).
INTERNAL_KINDS = frozenset({"sam_prepare"})


def is_internal(job: dict[str, Any]) -> bool:
    """Whether the Activity hides a job: one the application started by itself and that did not fail.

    Args:
        job: A job as the queue or the history gives it (``kind`` and ``status``).

    Returns:
        True for a job of an internal kind that did not fail; a failure stays in sight, so it can be read.
    """
    return job.get("kind") in INTERNAL_KINDS and job.get("status") != FAILED


def database_failure(exc: BaseException) -> bool:
    """Whether an exception says the FiftyOne database did not answer (or could not be started).

    Args:
        exc: the exception raised.

    Returns:
        True for FiftyOne's ``ServiceListenTimeout``, pymongo's ``ServerSelectionTimeoutError``, our
        ``DatabaseNotStarted`` and any error whose text names ``mongod``.
    """
    name = type(exc).__name__
    known = ("ServiceListenTimeout", "ServerSelectionTimeoutError", "DatabaseNotStarted")
    return name in known or "mongod" in message_of(exc)


def readable_error(exc: BaseException) -> str:
    """Message shown to people: no class name (it stays in the log, with the traceback).

    FiftyOne database failures get a hint, with the technical detail at the end.

    Args:
        exc: the exception that ended the job.

    Returns:
        The text to show; a generic sentence when the exception carries no message.
    """
    name = type(exc).__name__
    detail = f"{name}: {exc}"
    message = message_of(exc)
    if database_failure(exc):
        return (
            "The FiftyOne database did not respond. Try again; if it keeps failing, restart ActiveLabel "
            f"(another program using FiftyOne may be holding it). Details: {detail}"
        )
    return message or "The activity failed (no details were given)."


def publish_error(exc: BaseException) -> str:
    """What a result keeps when it could not be written to FiftyOne (its ``fiftyone_error``).

    A database that did not answer keeps only the code :data:`FIFTYONE_UNAVAILABLE`: the interface says it in
    its own language, in one short sentence, and the technical text (in the language of the system) stays in
    the log (#3453). Any other failure keeps its readable text.

    Args:
        exc: the exception raised while writing to FiftyOne.

    Returns:
        :data:`FIFTYONE_UNAVAILABLE`, or the readable text of the error.
    """
    return FIFTYONE_UNAVAILABLE if database_failure(exc) else readable_error(exc)


def failure_fields(exc: BaseException) -> dict[str, Any]:
    """The fields that tell people why a job failed.

    They are the readable text and, when the exception has them, the code and values the interface translates
    (the same ones a failed :class:`Job` keeps).

    Args:
        exc: the exception that ended the job.

    Returns:
        ``{"error", "error_code", "error_params"}``.
    """
    code, params = getattr(exc, "code", ""), getattr(exc, "params", {})
    return {
        "error": readable_error(exc),
        "error_code": code if isinstance(code, str) else "",
        "error_params": dict(params) if isinstance(params, dict) else {},
    }


class Cancelled(Exception):
    """The job was canceled by the user."""


class RecordedFailure(Exception):
    """A failure the job already logged and saved where its own screen reads it.

    Raised ``from`` the original exception: the job then ends failed with the readable text of that exception
    (as the Activity shows it), without a second traceback in the log.
    """


def check_cancelled() -> None:
    """Stop here if the job running in this thread was canceled (nothing happens outside a job).

    Raises:
        Cancelled: when cancellation of the current job was requested.
    """
    cancel = _CURRENT_CANCEL.get()
    if cancel is not None and cancel.is_set():
        raise Cancelled


def pause(seconds: float) -> None:
    """Wait ``seconds``, waking up at once when the job running in this thread is canceled.

    Args:
        seconds: How long to wait, in seconds.

    Raises:
        Cancelled: when cancellation of the current job was requested (before or during the wait).
    """
    cancel = _CURRENT_CANCEL.get()
    if cancel is None:
        time.sleep(seconds)
        return
    if cancel.wait(seconds):
        raise Cancelled


@dataclass
class Job:
    """State of one job, as the interface shows it."""

    id: str
    project_id: int
    kind: str
    status: str = QUEUED
    device: str = LIGHT  # lane of the global queue: light, cpu, cuda:N or mps (activelabel.jobs.scheduler)
    done: int = 0
    total: int = 0
    message: str = ""
    result: dict[str, Any] = field(default_factory=dict)
    params: dict[str, Any] = field(default_factory=dict)  # what the job is about (e.g. the run number)
    error: str = ""
    error_code: str = ""  # stable code of a failure the interface translates (see web/errors.py)
    error_params: dict[str, Any] = field(default_factory=dict)  # values for that translated text
    created: str = field(default_factory=now)
    started: str = ""
    finished: str = ""

    def as_dict(self) -> dict[str, Any]:
        """JSON-ready form.

        Returns:
            All the fields of the job as a dict.
        """
        return asdict(self)


class Progress:
    """Handle a job function uses to report progress and to notice cancellation."""

    def __init__(self, job: Job, cancel: threading.Event, limit: int = 0) -> None:
        """Bind the handle to one job.

        Args:
            job: the job whose numbers and message are updated.
            cancel: set by whoever cancels the job; ``check`` raises when it is set.
            limit: the minutes the job may run from now, 0 for no limit (#4057).
        """
        self._job = job
        self._cancel = cancel
        self._limit = limit
        self._deadline = clock() + limit * 60 if limit > 0 else None

    def update(self, done: int | None = None, total: int | None = None, message: str | None = None) -> None:
        """Report progress (any argument may be left out). Also checks for cancellation.

        Args:
            done: steps finished so far.
            total: steps in all.
            message: what the job is doing, for the interface.

        Raises:
            Cancelled: when cancellation was requested.
        """
        if total is not None:
            self._job.total = total
        if done is not None:
            self._job.done = done
        if message is not None:
            self._job.message = message
        self.check()

    def tag(self, **params: Any) -> None:
        """Add values to the job's ``params`` (what the job is about), e.g. the stage it reached.

        Args:
            **params: values to set; they stay on the job after it ends, also when it fails.
        """
        self._job.params.update(params)

    def share(self, start: int, end: int, message: str | None = None) -> Callable[[int, int], None]:
        """A reporter of a stage of the job: its own ``done`` of ``total`` fills ``start`` to ``end``.

        The job reports on a scale of its own (``total`` = 100 for percent); a function that only knows how
        many items it has handled gives its counts to the returned callable, and the bar advances inside
        the stage.

        Args:
            start: where the stage begins on the job's scale (the job's ``done`` at zero items).
            end: where the stage ends (the job's ``done`` when all the items are handled).
            message: what the job is doing during the stage, or None to keep the current message.

        Returns:
            A function ``(done, total)`` that updates the job (and checks for cancellation).
        """
        return partial(self._stage, start, end, message)

    def _stage(self, start: int, end: int, message: str | None, done: int, total: int) -> None:
        """Move the bar to the share of a stage that is done.

        Args:
            start: where the stage begins on the job's scale.
            end: where the stage ends on the job's scale.
            message: what the job is doing during the stage (None keeps the current message).
            done: items of the stage handled so far.
            total: items of the stage in all (zero means it has nothing to do and counts as complete).
        """
        fraction = min(1.0, done / total) if total > 0 else 1.0
        self.update(done=start + round((end - start) * fraction), message=message)

    def check(self) -> None:
        """Stop here if the job was canceled or ran past its time limit.

        Raises:
            Cancelled: when cancellation was requested.
            TimeLimitReached: when the job runs longer than the limit of the settings (it ends failed).
        """
        if self._cancel.is_set():
            raise Cancelled
        if self._deadline is not None and clock() > self._deadline:
            raise TimeLimitReached(self._limit)


JobFunction = Callable[[Progress], dict[str, Any] | None]


class JobManager:
    """Keeps the jobs of one part of the app; the :class:`Scheduler` decides when each one starts.

    Several managers may share one scheduler: their jobs then wait in the same lanes.
    """

    def __init__(
        self,
        workers: int = 1,
        keep: int = 50,
        scheduler: Scheduler | None = None,
        history: JobHistory | None = None,
    ) -> None:
        """Create the manager.

        Args:
            workers: how many light jobs may run at the same time when the manager has its own scheduler.
            keep: finished jobs kept in the list; the oldest finished ones are dropped past it.
            scheduler: the queue shared with other managers; by default one of its own, in memory.
            history: where every job that ends is recorded (it outlives a restart); None keeps nothing.
        """
        self.history = history
        self.scheduler = scheduler or Scheduler(limits=Limits(light=workers))
        self._jobs: dict[str, Job] = {}
        self._cancel: dict[str, threading.Event] = {}
        self._lock = threading.Lock()
        self._admission = KeyLockRegistry()
        self._keep = keep
        self._closing = False  # set by shutdown: a job it stops is kept in queue.json, not in the history

    def admission(self, project_id: int) -> threading.RLock:
        """The admission lock of a project: held while checking that it is idle and acting on it.

        Whoever checks :meth:`active` and then queues a job or writes the project's files holds this lock
        around both, so two requests cannot both find the project idle. :meth:`submit_if_idle` holds it.

        Args:
            project_id: the project.

        Returns:
            Its re-entrant lock (the same one every time).
        """
        return self._admission.lock_for(project_id)

    def submit_if_idle(
        self,
        project_id: int,
        kind: str,
        function: JobFunction,
        params: dict[str, Any] | None = None,
        device: str = LIGHT,
    ) -> Job:
        """Queue a job only when the project has none queued or running, as one step.

        Args:
            project_id: project the job belongs to.
            kind: what the job does.
            function: the work (see :meth:`submit`).
            params: say what the job is about.
            device: lane of the job (see :meth:`submit`).

        Returns:
            The job, in the queued state.

        Raises:
            JobRunning: ``busy`` when the project already has a job queued or running (HTTP 409).
        """
        with self.admission(project_id):
            if self.active(project_id):
                raise JobRunning(BUSY, BUSY_MESSAGE)
            return self.submit(project_id, kind, function, params, device)

    def submit_once(
        self,
        project_id: int,
        kind: str,
        function: JobFunction,
        params: dict[str, Any] | None = None,
        device: str = LIGHT,
    ) -> Job:
        """Queue a job, or return the same job already queued or running (a double click, two tabs, a retry).

        Args:
            project_id: project the job belongs to.
            kind: what the job does.
            function: the work (see :meth:`submit`).
            params: say what the job is about; a job of the same kind with other params is another job.
            device: lane of the job (see :meth:`submit`).

        Returns:
            The job of this kind and params that has not finished yet, or the new one.
        """
        wanted = dict(params or {})
        with self.admission(project_id):
            for job in self.active(project_id):
                if job.kind == kind and job.params == wanted:
                    return job
            return self.submit(project_id, kind, function, wanted, device)

    def submit(
        self,
        project_id: int,
        kind: str,
        function: JobFunction,
        params: dict[str, Any] | None = None,
        device: str = LIGHT,
    ) -> Job:
        """Queue a job and return its state (updated in place while it runs).

        Args:
            project_id: project the job belongs to.
            kind: what the job does (``import``, ``analyze``...).
            function: the work; receives a :class:`Progress` and may return a result dict.
            params: say what the job is about (for example ``{"number": 3}``) and are listed with it.
            device: lane of the job: ``light`` for an activity that computes little, otherwise the device
                it computes on (``cpu``, ``cuda:N``, ``mps``).

        Returns:
            The job, in the queued state.
        """
        job = Job(uuid.uuid4().hex[:12], project_id, kind, device=device, params=dict(params or {}))
        cancel = threading.Event()
        with self._lock:
            self._jobs[job.id] = job
            self._cancel[job.id] = cancel
            self._trim()
        self.scheduler.add(job, partial(self._run, job, cancel, function))
        return job

    def note_done(
        self, project_id: int, kind: str, params: dict[str, Any], result: dict[str, Any], started: str
    ) -> Job:
        """Record work a request already did as a job that is done, so the Activity lists it like any other.

        Nothing is queued or run: the job is only listed (the project's activity, the history on disk).

        Args:
            project_id: project the work belongs to.
            kind: what was done.
            params: what it was about.
            result: its outcome.
            started: when the work began (ISO 8601, UTC).

        Returns:
            The job, in the done state.
        """
        job = Job(uuid.uuid4().hex[:12], project_id, kind, params=dict(params), result=dict(result))
        job.started, job.finished, job.status = started, now(), DONE
        with self._lock:
            self._jobs[job.id] = job
            self._trim()
        self._record(job)
        return job

    def _run(self, job: Job, cancel: threading.Event, function: JobFunction) -> None:
        """Run one job in a worker thread, record how it ended and free its place in the queue.

        Args:
            job: the job to update.
            cancel: set when the job is canceled; a job canceled before it starts does not run.
            function: the work of the job.
        """
        try:
            self._execute(job, cancel, function, self._limit_of(job))
        finally:
            if not self._stopped_by_closing(job):
                self._record(job)
            self.scheduler.finished(job)

    def _limit_of(self, job: Job) -> int:
        """The minutes a job may run: the limit of the settings, none on the light lane (#4057).

        Args:
            job: the job that starts.

        Returns:
            The minutes, 0 for no limit.
        """
        if job.device == LIGHT:
            return 0
        try:
            return max(0, int(self.scheduler.time_limit()))
        except Exception:  # noqa: BLE001 - a setting that cannot be read never stops a job
            LOG.warning("The time limit of the jobs could not be read", exc_info=True)
            return 0

    def _stopped_by_closing(self, job: Job) -> bool:
        """Whether the app stopped a job by closing, with the job kept in ``queue.json`` (#3829).

        Such a job is not ended: the next start goes on with it or lists it as interrupted
        (:meth:`~activelabel.training.runs.recovery.Recovery.recover`), so the history does not list it as
        canceled.

        Args:
            job: the job that ended.

        Returns:
            True when it was canceled by :meth:`shutdown` and the queue is saved to a file.
        """
        return self._closing and job.status == CANCELLED and self.scheduler.path is not None

    def _record(self, job: Job) -> None:
        """Keep a job that ended in the history (when the manager has one).

        Args:
            job: the finished job.
        """
        if self.history is not None:
            self.history.record(job)

    @staticmethod
    def _execute(job: Job, cancel: threading.Event, function: JobFunction, limit: int = 0) -> None:
        """Run the work of a job and record how it ended.

        Args:
            job: the job to update.
            cancel: set when the job is canceled.
            function: the work of the job.
            limit: the minutes it may run, 0 for no limit (past it, it ends failed: ``job_time_limit``).
        """
        if cancel.is_set():
            job.started, job.finished = "", now()  # the queue stamped the start; it never ran
            job.status = CANCELLED
            return
        job.status, job.started = RUNNING, job.started or now()  # the queue stamped it when it let the job go
        token = _CURRENT_CANCEL.set(cancel)
        try:
            job.result = function(Progress(job, cancel, limit)) or {}
            job.finished = now()
            job.status = DONE  # last: a reader that sees DONE finds the result and the end time
        except Cancelled:
            job.finished = now()
            job.status = CANCELLED
        except RecordedFailure as exc:
            JobManager._fail(job, exc.__cause__ or exc)
        except Exception as exc:  # noqa: BLE001 - shown to the user, the service keeps running
            LOG.error("Job %s (%s) failed: %s", job.id, job.kind, traceback.format_exc(limit=5))
            JobManager._fail(job, exc)
        finally:
            _CURRENT_CANCEL.reset(token)

    @staticmethod
    def _fail(job: Job, exc: BaseException) -> None:
        """Record that a job failed.

        Args:
            job: the job to update.
            exc: the exception that ended it.
        """
        failure = failure_fields(exc)
        job.error, job.error_code, job.error_params = (
            failure["error"],
            failure["error_code"],
            failure["error_params"],
        )
        job.result = {}
        job.finished = now()
        job.status = FAILED  # last: a reader that sees FAILED finds the error and the traceback

    def cancel(self, job_id: str) -> Job:
        """Stop a job: a queued one leaves the queue at once, a running one stops at its next check.

        Args:
            job_id: id of the job.

        Returns:
            The job (already finished jobs are returned unchanged).

        Raises:
            KeyError: unknown job.
        """
        with self._lock:
            job = self._jobs[job_id]
            event = self._cancel[job_id]
        if job.status not in FINISHED:
            event.set()
            if job.status == QUEUED and self.scheduler.discard(job):
                job.finished, job.message = now(), ""
                job.status = CANCELLED
                self._record(job)
            elif job.status == QUEUED:
                job.message = "Cancelling…"  # it is starting: it stops at its first check
        return job

    def get(self, job_id: str) -> Job:
        """One job.

        Args:
            job_id: id of the job.

        Returns:
            The job.

        Raises:
            KeyError: unknown job.
        """
        return self._jobs[job_id]

    def list(self, project_id: int | None = None) -> list[Job]:
        """Jobs, newest first (optionally of one project).

        Args:
            project_id: only the jobs of this project; None for all.

        Returns:
            The jobs, newest first.
        """
        with self._lock:  # submit and clear change the dict from other threads
            jobs = [j for j in self._jobs.values() if project_id is None or j.project_id == project_id]
        # whole-second times: reversing first keeps the newest job of a second first (stable sort)
        return sorted(reversed(jobs), key=lambda j: j.created, reverse=True)

    def active(self, project_id: int) -> builtins.list[Job]:
        """Queued or running jobs of a project.

        Args:
            project_id: the project.

        Returns:
            The jobs that have not finished.
        """
        return [j for j in self.list(project_id) if j.status not in FINISHED]

    def clear(self, project_id: int) -> int:
        """Remove the finished jobs of a project (queued and running ones stay).

        Args:
            project_id: the project.

        Returns:
            How many jobs were removed.
        """
        with self._lock:
            finished = [
                j.id for j in self._jobs.values() if j.project_id == project_id and j.status in FINISHED
            ]
            for job_id in finished:
                self._jobs.pop(job_id, None)
                self._cancel.pop(job_id, None)
        return len(finished)

    def forget(self, match: Callable[[dict[str, Any]], bool]) -> builtins.list[str]:
        """Remove finished jobs of any project (queued and running ones stay).

        Args:
            match: Tells, for a finished job (as :meth:`Job.as_dict` gives it), whether it goes.

        Returns:
            The ids of the jobs removed.
        """
        with self._lock:
            gone = [j.id for j in self._jobs.values() if j.status in FINISHED and match(j.as_dict())]
            for job_id in gone:
                self._jobs.pop(job_id, None)
                self._cancel.pop(job_id, None)
        return gone

    def _trim(self) -> None:
        """Drop the oldest finished jobs when there are more than ``keep`` jobs."""
        finished = [j for j in sorted(self._jobs.values(), key=lambda j: j.created) if j.status in FINISHED]
        for job in finished[: max(0, len(self._jobs) - self._keep)]:
            self._jobs.pop(job.id, None)
            self._cancel.pop(job.id, None)

    def shutdown(self) -> None:
        """Close the queue (what waits or runs stays in ``queue.json`` for the restart); cancel what runs."""
        self._closing = True
        self.scheduler.close()
        with self._lock:
            events = list(self._cancel.values())
        for event in events:
            event.set()
