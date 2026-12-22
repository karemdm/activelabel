import os
import threading

import pytest

from activelabel.core.constants import CANCELLED, DONE, FAILED, QUEUED, RUNNING
from activelabel.jobs.state_store import StateStore
from activelabel.jobs.tool_job import JobRunning, ToolJob, cancel_tool, tell_message, tool_state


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


def _lifecycle(project_dir, *key):
    return ToolJob.of(StateStore(project_dir, "x.json"), "worker", "x_running")


def test_tool_state_and_cancel_tool_use_the_lifecycle_made_for_the_project(tmp_path):
    runner = FakeRunner()
    assert tool_state(_lifecycle, runner, tmp_path) == {}
    _lifecycle(tmp_path).start(runner, runner.enqueue)
    queued = tool_state(_lifecycle, runner, tmp_path, "any key")
    assert queued["status"] == QUEUED
    cancelled = cancel_tool(_lifecycle, runner, 7, tmp_path, "any key")
    assert cancelled["status"] == CANCELLED and runner.cancelled == [(7, "j1", "worker")]


def test_tell_message_keeps_the_step_in_the_state_file(tmp_path):
    store = StateStore(tmp_path, "x.json")
    tell_message(store, "train_env_install:torch")
    assert store.read() == {"message": "train_env_install:torch"}
