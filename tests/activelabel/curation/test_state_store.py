import os
import threading

import pytest

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.curation.state_store import JobRunning, StateStore, ToolJob, _lock


def test_nothing_is_saved_at_first(tmp_path):
    assert StateStore(tmp_path, "x.json").read() == {}


def test_update_merges_fields_and_keeps_the_others(tmp_path):
    store = StateStore(tmp_path, "x.json")
    assert store.update(status="queued", n=1) == {"status": "queued", "n": 1}
    assert store.update(status="done") == {"status": "done", "n": 1}
    assert StateStore(tmp_path, "x.json").read() == {"status": "done", "n": 1}


def test_the_files_of_one_project_are_independent(tmp_path):
    StateStore(tmp_path, "a.json").update(v=1)
    assert StateStore(tmp_path, "b.json").read() == {}


def test_clear_deletes_the_state_and_tolerates_none(tmp_path):
    store = StateStore(tmp_path, "x.json")
    store.update(v=1)
    store.clear()
    assert store.read() == {} and not store.path.exists()
    store.clear()


def test_a_file_that_is_not_an_object_reads_as_empty(tmp_path):
    (tmp_path / "x.json").write_text("[1, 2]", encoding="utf-8")
    assert StateStore(tmp_path, "x.json").read() == {}


def test_stores_of_the_same_file_share_one_reentrant_lock(tmp_path):
    first, second = StateStore(tmp_path, "x.json"), StateStore(tmp_path, "x.json")
    assert first.lock is second.lock is _lock(tmp_path / "x.json")
    assert first.lock is not StateStore(tmp_path, "y.json").lock
    with first.lock, second.lock:  # re-entrant: update inside a held lock does not deadlock
        first.update(v=1)


def test_concurrent_updates_do_not_lose_fields(tmp_path):
    store = StateStore(tmp_path, "x.json")
    threads = [threading.Thread(target=store.update, kwargs={f"k{n}": n}) for n in range(20)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert store.read() == {f"k{n}": n for n in range(20)}


class FakeRunner:
    """The queue part of the training runner: the jobs it knows and the cancels it was asked for."""

    def __init__(self):
        self.jobs = set()
        self.cancelled = []
        self.queued = 0

    def tool_job(self, job_id):
        return job_id if job_id in self.jobs else None

    def cancel_tool(self, project_id, job_id, name):
        self.cancelled.append((project_id, job_id, name))

    def enqueue(self):
        self.queued += 1
        job_id = f"j{self.queued}"
        self.jobs.add(job_id)
        return job_id


def _job(tmp_path):
    return ToolJob.of(StateStore(tmp_path, "x.json"), "worker", "x_running")


def _start_after(barrier, job, runner, refused):
    barrier.wait()
    try:
        job.start(runner, runner.enqueue)
    except JobRunning:
        refused.append(1)


def test_start_saves_the_job_queued_with_its_id(tmp_path):
    runner = FakeRunner()
    data = _job(tmp_path).start(runner, runner.enqueue, created="t", error="")
    assert data == {"status": QUEUED, "created": "t", "error": "", "job": "j1"}


def test_a_second_start_is_refused_while_the_first_is_queued(tmp_path):
    runner = FakeRunner()
    job = _job(tmp_path)
    job.start(runner, runner.enqueue)
    with pytest.raises(JobRunning) as caught:
        job.start(runner, runner.enqueue)
    assert caught.value.code == "x_running" and runner.queued == 1


def test_starts_at_the_same_time_queue_one_job(tmp_path):
    runner, job, refused = FakeRunner(), _job(tmp_path), []
    barrier = threading.Barrier(8)
    threads = [threading.Thread(target=_start_after, args=(barrier, job, runner, refused)) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert runner.queued == 1 and len(refused) == 7
    assert job.read()["job"] == "j1"


def test_a_start_after_a_lost_job_records_it_and_queues_a_new_one(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.write(status=RUNNING, job="gone", phase="scoring")
    assert job.start(runner, runner.enqueue)["job"] == "j1"


def test_state_of_a_live_job_writes_nothing(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.start(runner, runner.enqueue)
    path = tmp_path / "x.json"
    before = (path.read_bytes(), os.stat(path).st_mtime_ns)
    assert job.state(runner)["status"] == QUEUED
    assert (path.read_bytes(), os.stat(path).st_mtime_ns) == before


def test_state_waits_for_a_start_in_progress_instead_of_marking_it_interrupted(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.write(status=DONE, job="old")
    with job.lock:  # a start between saving "queued" (old job id) and saving the new id
        job.write(status=QUEUED)
        result = []
        reader = threading.Thread(target=lambda: result.append(job.state(runner)))
        reader.start()
        reader.join(0.2)
        assert reader.is_alive()  # the poll waits for the lock
        job.write(job=runner.enqueue())
    reader.join()
    assert result[0]["status"] == QUEUED and result[0]["job"] == "j1"


def test_state_records_a_job_the_queue_lost_as_interrupted(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.write(status=RUNNING, job="gone", phase="scoring")
    data = job.state(runner)
    assert data["status"] == FAILED and data["error"] == "interrupted" and data["phase"] == ""
    assert job.read()["status"] == FAILED


def test_an_interrupted_job_without_phase_gets_none(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.write(status=QUEUED, job="gone")
    assert "phase" not in job.state(runner)


def test_cancel_of_a_queued_job_records_it(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.start(runner, runner.enqueue, phase="")
    data = job.cancel(runner, 7)
    assert data["status"] == CANCELLED and runner.cancelled == [(7, "j1", "worker")]


def test_cancel_of_a_running_job_leaves_the_state_to_the_job(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    job.start(runner, runner.enqueue)
    job.write(status=RUNNING)
    assert job.cancel(runner, 7)["status"] == RUNNING and runner.cancelled == [(7, "j1", "worker")]


def test_cancel_of_an_ended_or_lost_job_cancels_nothing(tmp_path):
    runner, job = FakeRunner(), _job(tmp_path)
    assert job.cancel(runner, 7) == {}
    job.write(status=RUNNING, job="gone")
    assert job.cancel(runner, 7)["status"] == FAILED and runner.cancelled == []
