import json
import threading
import time
from functools import partial, partialmethod

import pytest
from races import start, start_blocked
from raisers import Raises

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.core.textcheck import message_of
from activelabel.jobs import jobs as jobs_module
from activelabel.jobs.history import JobHistory
from activelabel.jobs.jobs import (
    BUSY,
    FIFTYONE_UNAVAILABLE,
    Cancelled,
    Job,
    JobManager,
    RecordedFailure,
    check_cancelled,
    database_failure,
    failure_fields,
    is_internal,
    pause,
    publish_error,
    readable_error,
)
from activelabel.jobs.scheduler import CPU, Limits, Scheduler
from activelabel.jobs.tool_job import JobRunning
from activelabel.sync.contract import ToolError


def wait(job, timeout=5.0):
    end = time.time() + timeout
    while job.status not in (DONE, FAILED, CANCELLED) and time.time() < end:
        time.sleep(0.01)
    return job


def _cancelled(progress):
    raise Cancelled


def _failing(progress):
    raise ValueError("boom")


def _record_order(self, order, original, name, value):
    """``Job.__setattr__`` that notes the order in which ``finished`` and ``status`` are set."""
    if name == "status" or (name == "finished" and value):  # the dataclass init sets finished to ""
        order.append((name, value if name == "status" else "set"))
    original(self, name, value)


def _three_steps(progress):
    """Work that reports three steps and gives ``{"n": 3}``."""
    for i in range(3):
        progress.update(i + 1, 3, f"step {i + 1}")
    return {"n": 3}


def _tag_then_fail(progress):
    """Work that tags a stage and then fails."""
    progress.tag(stage="writing")
    raise RuntimeError("boom")


def _run_until_cancelled(started, progress):
    """Work that runs, announcing itself in ``started``, until the job is canceled."""
    started.set()
    while True:
        progress.check()
        time.sleep(0.01)


def _stages(jobs, seen, progress):
    """Work that goes through two stages of the scale, noting what the job shows."""
    (shown,) = jobs.list(1)
    progress.update(done=0, total=100)
    stage = progress.share(0, 70, "Preparing")
    for handled in (0, 5, 10):
        stage(handled, 10)
        seen.append((shown.done, shown.message))
    progress.share(70, 100)(0, 0)  # nothing to do: the stage counts as complete
    seen.append((shown.done, shown.message))


def _cancel_in_a_stage(jobs, progress):
    """Work that cancels its own job and then reports a stage."""
    jobs.cancel(jobs.list(1)[0].id)
    progress.share(0, 50)(1, 2)  # raises Canceled


class _Coded(RuntimeError):
    """An error that carries a code and values for the interface."""

    code = "path_too_long"
    params = {"limit": 90}


class ServiceListenTimeout(Exception):
    """Named as the error FiftyOne raises when its database does not answer."""


def _wait_after_check(original, checking, go_on, project_id):
    """``active`` where the first caller stops between its check and its queueing."""
    found = original(project_id)
    if not checking.is_set():
        checking.set()
        go_on.wait(5)
    return found


@pytest.mark.parametrize(
    ("work", "final"), [(lambda progress: {"n": 1}, DONE), (_cancelled, CANCELLED), (_failing, FAILED)]
)
def test_finished_is_written_before_the_final_status(monkeypatch, work, final):
    """A poll that sees a final status must also find ``finished`` (and the result)."""
    order: list[tuple[str, object]] = []
    monkeypatch.setattr(Job, "__setattr__", partialmethod(_record_order, order, Job.__setattr__))
    wait(JobManager().submit(1, "demo", work))
    assert order.index(("finished", "set")) < order.index(("status", final))


def test_job_runs_and_reports():
    jobs = JobManager()

    job = wait(jobs.submit(1, "demo", _three_steps))
    assert (job.status, job.done, job.total, job.result) == (DONE, 3, 3, {"n": 3})
    assert jobs.list(1) == [job] and jobs.list(2) == []


def test_note_done_lists_work_a_request_already_did():
    jobs = JobManager()

    job = jobs.note_done(
        1, "annotations_import", {"mode": "replace"}, {"labels_imported": 3}, "2026-12-29T10:00:00+00:00"
    )
    assert (job.status, job.result, job.params, job.started) == (
        DONE,
        {"labels_imported": 3},
        {"mode": "replace"},
        "2026-12-29T10:00:00+00:00",
    )
    assert job.finished and jobs.list(1) == [job] and not jobs.active(1)


def test_a_failed_job_keeps_the_values_it_tagged():
    job = wait(JobManager().submit(1, "demo", _tag_then_fail, {"plan_id": "x"}))
    assert (job.status, job.params) == (FAILED, {"plan_id": "x", "stage": "writing"})


def test_failure_is_captured():
    jobs = JobManager()
    job = wait(jobs.submit(1, "demo", lambda progress: 1 / 0))
    assert job.status == FAILED and "division by zero" in job.error


def test_cancel_running_and_queued():
    jobs = JobManager()
    started = threading.Event()
    running = jobs.submit(1, "slow", partial(_run_until_cancelled, started))
    queued = jobs.submit(1, "next", lambda progress: {"ran": True})
    started.wait(2)
    assert {j.id for j in jobs.active(1)} == {running.id, queued.id}
    jobs.cancel(queued.id)
    jobs.cancel(running.id)
    assert wait(running).status == CANCELLED
    assert wait(queued).status == CANCELLED and queued.result == {}


def test_clear_removes_only_finished_jobs_of_the_project():
    jobs = JobManager()
    started = threading.Event()
    wait(jobs.submit(1, "a", lambda progress: {}))
    other = wait(jobs.submit(2, "b", lambda progress: {}))
    wait(jobs.submit(1, "c", lambda progress: 1 / 0))

    running = jobs.submit(1, "slow", partial(_run_until_cancelled, started))
    queued = jobs.submit(1, "next", lambda progress: {})
    started.wait(2)
    assert jobs.clear(1) == 2
    assert {j.id for j in jobs.list(1)} == {running.id, queued.id}
    assert jobs.list(2) == [other]
    jobs.cancel(running.id)
    jobs.cancel(queued.id)
    wait(running)
    wait(queued)
    assert jobs.clear(1) == 2 and jobs.clear(1) == 0


def test_forget_removes_the_finished_jobs_it_matches_of_every_project():
    jobs = JobManager()
    started = threading.Event()
    one = wait(jobs.submit(1, "a", lambda progress: {}))
    two = wait(jobs.submit(2, "b", lambda progress: 1 / 0))
    keep = wait(jobs.submit(2, "keep", lambda progress: {}))
    running = jobs.submit(1, "slow", partial(_run_until_cancelled, started))
    started.wait(2)
    assert sorted(jobs.forget(lambda job: job["kind"] != "keep")) == sorted([one.id, two.id])
    assert {j.id for j in jobs.list()} == {keep.id, running.id}
    jobs.cancel(running.id)
    wait(running)


def test_fiftyone_database_errors_are_readable():
    message = readable_error(ServiceListenTimeout("DatabaseService failed to bind to port"))
    assert message.startswith("The FiftyOne database did not respond") and "ServiceListenTimeout" in message
    assert readable_error(ValueError("x")) == "x"


def test_a_database_that_did_not_answer_is_kept_as_a_code_for_fiftyone_results():
    """#3453: the map showed the raw pymongo text (TopologyDescription, in the language of the system)."""
    assert publish_error(ServiceListenTimeout("DatabaseService failed to bind")) == FIFTYONE_UNAVAILABLE
    assert publish_error(ValueError("bad field")) == "bad field"


def test_error_message_has_no_class_name_and_the_result_has_no_traceback(caplog):
    jobs = JobManager()
    with caplog.at_level("ERROR", logger="activelabel.jobs.jobs"):
        job = wait(jobs.submit(1, "demo", lambda progress: int("x")))
    assert job.status == FAILED and "ValueError" not in job.error and "invalid literal" in job.error
    assert job.result == {}  # nothing technical reaches the interface
    assert "ValueError" in caplog.text  # the traceback goes to the log


def test_a_coded_error_keeps_its_code_and_params_in_the_job():
    job = wait(JobManager().submit(1, "demo", Raises(ToolError("CVAT error 500.", "cvat_error", status=500))))
    assert (job.error, job.error_code, job.error_params) == ("CVAT error 500.", "cvat_error", {"status": 500})
    assert job.as_dict()["error_code"] == "cvat_error"
    plain = wait(JobManager().submit(1, "demo", lambda progress: 1 / 0))
    assert (plain.error_code, plain.error_params) == ("", {})


def test_error_text_has_no_quotes_from_a_key_error():
    assert readable_error(KeyError("The image is gone")) == "The image is gone"
    assert message_of(ValueError("A project named 'x'")) == "A project named 'x'"
    assert message_of(KeyError(7)) == "7"
    assert readable_error(RuntimeError()) == "The activity failed (no details were given)."


class ServerSelectionTimeoutError(Exception):
    """Same name as pymongo's error when the database does not answer."""


def test_database_failure_recognises_the_fiftyone_database_errors():
    assert database_failure(ServerSelectionTimeoutError("Timeout: 30s"))
    assert database_failure(OSError("mongod exited"))
    assert not database_failure(ValueError("x"))


# -- the global queue ------------------------------------------------------------------


class Gate:
    """A job function that records its start and holds until released."""

    def __init__(self, log: list[str], name: str) -> None:
        self.log, self.name = log, name
        self.started, self.release = threading.Event(), threading.Event()
        self.thread: threading.Thread | None = None

    def __call__(self, progress):
        self.thread = threading.current_thread()
        self.log.append(self.name)
        self.started.set()
        self.release.wait(5)
        return {"name": self.name}


def never(progress):
    raise AssertionError("a cancelled job must not run")


def test_a_job_has_the_light_lane_by_default_and_the_device_it_was_given():
    jobs = JobManager()
    light = wait(jobs.submit(1, "demo", lambda progress: {}))
    heavy = wait(jobs.submit(1, "demo", lambda progress: {}, device="cuda:1"))
    assert (light.device, heavy.device) == ("light", "cuda:1")


def test_managers_that_share_a_scheduler_wait_in_the_same_lane():
    shared = Scheduler()
    first, second = JobManager(scheduler=shared), JobManager(scheduler=shared)
    log: list[str] = []
    a, b = Gate(log, "a"), Gate(log, "b")
    job_a = first.submit(1, "x", a, device=CPU)
    job_b = second.submit(2, "y", b, device=CPU)
    assert a.started.wait(2)
    assert job_b.status == QUEUED and shared.position(job_b.id) == 1  # the lane is taken until a ends
    assert log == ["a"]
    a.release.set()
    assert b.started.wait(2)
    b.release.set()
    assert wait(job_a).status == DONE and wait(job_b).status == DONE and log == ["a", "b"]


def test_different_lanes_of_a_shared_scheduler_run_together():
    shared = Scheduler()
    first, second = JobManager(scheduler=shared), JobManager(scheduler=shared)
    log: list[str] = []
    a, b = Gate(log, "a"), Gate(log, "b")
    job_a = first.submit(1, "x", a, device="cuda:0")
    job_b = second.submit(1, "y", b, device=CPU)
    assert a.started.wait(2) and b.started.wait(2)
    assert job_a.status == RUNNING and job_b.status == RUNNING
    a.release.set()
    b.release.set()
    wait(job_a)
    wait(job_b)


def test_cancelling_a_queued_job_cancels_it_at_once_and_it_never_runs():
    jobs = JobManager()
    log: list[str] = []
    blocker = Gate(log, "blocker")
    running = jobs.submit(1, "x", blocker, device=CPU)
    queued = jobs.submit(1, "y", never, device=CPU)
    assert blocker.started.wait(2)
    assert jobs.cancel(queued.id).status == CANCELLED  # no waiting for the lane to free up
    assert queued.finished and jobs.scheduler.position(queued.id) is None
    blocker.release.set()
    assert wait(running).status == DONE
    assert jobs.active(1) == [] and queued.status == CANCELLED and queued.started == ""


def test_cancelling_a_job_that_is_starting_stops_it_before_it_runs(monkeypatch):
    jobs = JobManager()
    log: list[str] = []
    blocker = Gate(log, "blocker")
    running = jobs.submit(1, "x", blocker, device=CPU)
    queued = jobs.submit(1, "y", never, device=CPU)
    assert blocker.started.wait(2)
    monkeypatch.setattr(jobs.scheduler, "discard", lambda job: False)  # the scheduler had just started it
    answer = jobs.cancel(queued.id)
    assert answer.status == QUEUED and answer.message.startswith("Cancelling")
    blocker.release.set()
    assert wait(running).status == DONE and wait(queued).status == CANCELLED and queued.result == {}


def test_cancelling_a_finished_job_changes_nothing():
    jobs = JobManager()
    job = wait(jobs.submit(1, "x", lambda progress: {"n": 1}))
    assert jobs.cancel(job.id).status == DONE
    with pytest.raises(KeyError):
        jobs.cancel("nothing")


def test_shutdown_keeps_what_was_queued_in_queue_json(tmp_path):
    path = tmp_path / "queue.json"
    jobs = JobManager(scheduler=Scheduler(path, Limits(cpu=1)))
    blocker = Gate([], "blocker")
    running = jobs.submit(1, "training", blocker, {"number": 1}, device=CPU)
    waiting = jobs.submit(1, "training", never, {"number": 2}, device=CPU)
    assert blocker.started.wait(2)
    before = json.loads(path.read_text(encoding="utf-8"))
    jobs.shutdown()
    blocker.release.set()
    wait(running)
    blocker.thread.join(5)  # its end, and what the queue saves after it, are done
    assert not blocker.thread.is_alive()
    after = json.loads(path.read_text(encoding="utf-8"))
    assert after == before
    assert [(e["id"], e["status"]) for e in after["jobs"]] == [
        (running.id, "running"),
        (waiting.id, "queued"),
    ]
    assert waiting.status == QUEUED  # it never started


def test_jobs_of_the_same_second_are_listed_newest_first():
    jobs = JobManager()
    kinds = ("sync_plan", "sync_apply", "sync_plan")
    made = [wait(jobs.submit(1, kind, lambda progress: {})) for kind in kinds]
    for job in made:
        job.created = "2026-12-23T15:00:00+00:00"  # the time is in whole seconds
    assert [j.id for j in jobs.list(1)] == [j.id for j in reversed(made)]


def test_a_stage_moves_the_bar_inside_its_share_of_the_scale():
    jobs = JobManager()
    seen: list = []
    wait(jobs.submit(1, "demo", partial(_stages, jobs, seen)))
    assert seen == [(0, "Preparing"), (35, "Preparing"), (70, "Preparing"), (100, "Preparing")]


def test_a_stage_stops_a_cancelled_job():
    jobs = JobManager()

    job = jobs.submit(1, "demo", partial(_cancel_in_a_stage, jobs))
    assert wait(job).status == CANCELLED


def pause_long(progress):
    pause(30.0)
    return {"reached": True}


def test_pause_wakes_up_and_stops_when_the_job_is_cancelled():
    jobs = JobManager()
    job = jobs.submit(1, "sync_apply", pause_long)
    end = time.time() + 5
    while job.status != RUNNING and time.time() < end:
        time.sleep(0.01)
    started = time.time()
    jobs.cancel(job.id)
    assert wait(job).status == CANCELLED and time.time() - started < 2.0
    assert job.result == {}


def test_check_cancelled_and_pause_outside_a_job_only_wait():
    check_cancelled()  # no job in this thread: nothing to stop
    started = time.time()
    pause(0.05)
    assert time.time() - started >= 0.04


GATE = threading.Event()


def check_after_the_gate(progress):
    GATE.wait(5)
    check_cancelled()  # no Progress used: the flag comes from the job of this thread
    return {"reached": True}


def test_check_cancelled_reads_the_flag_of_the_job_of_the_thread():
    GATE.clear()
    jobs = JobManager()
    job = jobs.submit(1, "sync_plan", check_after_the_gate)
    end = time.time() + 5
    while job.status != RUNNING and time.time() < end:
        time.sleep(0.01)
    jobs.cancel(job.id)
    GATE.set()
    assert wait(job).status == CANCELLED and job.result == {}


def test_failure_fields_carry_the_code_and_values_the_interface_translates():
    assert failure_fields(_Coded("too long")) == {
        "error": "too long",
        "error_code": "path_too_long",
        "error_params": {"limit": 90},
    }
    assert failure_fields(ValueError("x")) == {"error": "x", "error_code": "", "error_params": {}}


def test_submit_if_idle_queues_a_job_when_the_project_is_idle():
    manager = JobManager()
    job = manager.submit_if_idle(1, "import", lambda progress: {"ok": True})
    assert wait(job).status == DONE and job.result == {"ok": True}


def test_submit_if_idle_refuses_a_second_job_of_the_same_project_with_busy():
    manager = JobManager()
    gate = threading.Event()
    first = manager.submit_if_idle(1, "import", lambda progress: gate.wait(5) and {})
    with pytest.raises(JobRunning) as caught:
        manager.submit_if_idle(1, "sync", lambda progress: {})
    assert caught.value.code == BUSY
    assert manager.submit_if_idle(2, "sync", lambda progress: {}).project_id == 2  # other projects go on
    gate.set()
    wait(first)


def test_two_concurrent_submits_queue_one_job_and_refuse_the_other(monkeypatch):
    manager, gate = JobManager(), threading.Event()
    checking, go_on = threading.Event(), threading.Event()
    monkeypatch.setattr(manager, "active", partial(_wait_after_check, manager.active, checking, go_on))
    errors: list[BaseException] = []
    first = start(lambda: manager.submit_if_idle(1, "pull", lambda progress: gate.wait(5) and {}), errors)
    assert checking.wait(5)
    second = start_blocked(lambda: manager.submit_if_idle(1, "pull", lambda progress: {}), errors)
    go_on.set()
    first.join(5)
    second.join(5)
    gate.set()
    assert len(manager.list(1)) == 1
    assert [type(e) for e in errors] == [JobRunning] and errors[0].code == BUSY


def _fail(progress):
    raise ValueError("boom")


def test_every_job_that_ends_is_recorded_in_the_history(tmp_path):
    history = JobHistory(tmp_path / "history.jsonl")
    jobs = JobManager(history=history)
    gate = threading.Event()
    blocker = jobs.submit(1, "slow", lambda progress: gate.wait(5) and {})
    waiting = jobs.submit(1, "next", lambda progress: {})
    jobs.cancel(waiting.id)
    gate.set()
    failed = jobs.submit(1, "bad", _fail)
    wait(blocker), wait(failed)
    deadline = time.monotonic() + 5
    while len(history.list()) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    saved = {e["id"]: e["status"] for e in JobHistory(tmp_path / "history.jsonl").list()}
    assert saved == {waiting.id: CANCELLED, blocker.id: DONE, failed.id: FAILED}


def _stops_when_asked(progress):
    while True:
        progress.check()
        time.sleep(0.01)


@pytest.mark.parametrize(("saved", "listed"), [(True, False), (False, True)])
def test_a_job_the_app_stops_by_closing_stays_out_of_the_history_while_queue_json_keeps_it(
    tmp_path, saved, listed
):
    """#3829: the next start goes on with it or lists it as interrupted; it was never canceled."""
    history = JobHistory(tmp_path / "history.jsonl")
    scheduler = Scheduler(tmp_path / "queue.json" if saved else None)
    jobs = JobManager(scheduler=scheduler, history=history)
    job = jobs.submit(1, "analyze", _stops_when_asked)
    wait_until = time.monotonic() + 5
    while job.status != RUNNING and time.monotonic() < wait_until:
        time.sleep(0.01)
    jobs.shutdown()
    assert wait(job).status == CANCELLED
    time.sleep(0.2)  # the record follows the end of the job
    assert bool(history.list()) is listed


def _recorded(progress):
    try:
        raise ValueError("no images to map")
    except ValueError as exc:
        raise RecordedFailure from exc


def test_a_recorded_failure_ends_the_job_failed_with_the_original_text(caplog):
    job = wait(JobManager().submit(1, "similarity", _recorded))
    assert job.status == FAILED and job.error == "no images to map"
    assert "Job " not in caplog.text  # the job logged its own failure: no second traceback


def test_submit_once_gives_back_the_same_job_while_it_has_not_finished():
    manager, gate = JobManager(), threading.Event()
    first = manager.submit_once(1, "project_export", lambda progress: gate.wait(5) and {}, {"models": True})
    again = manager.submit_once(1, "project_export", lambda progress: {}, {"models": True})
    other = manager.submit_once(1, "project_export", lambda progress: {}, {"models": False})
    elsewhere = manager.submit_once(2, "project_export", lambda progress: {}, {"models": True})
    assert again is first and other is not first and elsewhere is not first
    assert len(manager.list(1)) == 2
    gate.set()
    wait(first)
    wait(other)
    after = manager.submit_once(1, "project_export", lambda progress: {}, {"models": True})
    assert after is not first  # a finished job is not given back: asking again does the work again
    wait(after)


@pytest.mark.parametrize(
    ("kind", "status", "hidden"),
    [
        ("sam_prepare", "running", True),
        ("sam_prepare", "done", True),
        ("sam_prepare", "cancelled", True),
        ("sam_prepare", "failed", False),
        ("analyze", "done", False),
    ],
)
def test_is_internal_hides_the_jobs_the_app_starts_by_itself_but_never_a_failure(
    kind: str, status: str, hidden: bool
) -> None:
    assert is_internal({"kind": kind, "status": status}) is hidden


def _past_the_limit(clock, progress):
    """Work that lets two hours pass on the job clock, then checks."""
    clock[0] += 7200
    progress.check()
    return {"late": True}


def test_a_device_job_past_the_time_limit_ends_failed_with_the_reason(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(jobs_module, "clock", lambda: clock[0])
    jobs = JobManager()
    jobs.scheduler.time_limit = lambda: 60
    job = wait(jobs.submit(1, "train", partial(_past_the_limit, clock), device=CPU))
    assert (job.status, job.error_code, job.error_params) == (FAILED, "job_time_limit", {"minutes": 60})


def test_a_light_job_and_a_job_with_no_limit_are_never_stopped_by_the_clock(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(jobs_module, "clock", lambda: clock[0])
    limited = JobManager()
    limited.scheduler.time_limit = lambda: 60
    light = wait(limited.submit(1, "import", partial(_past_the_limit, clock)))
    free = JobManager()
    heavy = wait(free.submit(1, "train", partial(_past_the_limit, clock), device=CPU))
    assert (light.status, heavy.status) == (DONE, DONE)


def test_a_limit_that_cannot_be_read_never_stops_a_job(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(jobs_module, "clock", lambda: clock[0])
    jobs = JobManager()
    jobs.scheduler.time_limit = Raises(OSError("locked"))
    assert wait(jobs.submit(1, "train", partial(_past_the_limit, clock), device=CPU)).status == DONE
