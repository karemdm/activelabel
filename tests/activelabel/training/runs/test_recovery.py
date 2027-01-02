"""Recovery at startup: interrupted runs, children, tools and exports; the saved order of the queue."""

import json
import os
import stat
import subprocess
import sys
from datetime import UTC, datetime

import pytest
from raisers import Raises
from runner_cases import (  # noqa: F401  (pytest fixtures)
    Hold,
    Recorder,
    composite,
    crashed_run,
    finished_model,
    fresh,
    new_run,
    new_run_on,
    resumable,
)
from training_fakes import FAKE_PREDICT, finished, tmp_dirs, wait_for

from activelabel.core.constants import QUEUED
from activelabel.jobs.history import JobHistory
from activelabel.jobs.scheduler import Scheduler
from activelabel.labels.model import load_annotations, save_annotations
from activelabel.preannotate import marks
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.environment import orphans
from activelabel.training.models.store import ModelStore
from activelabel.training.runs.recovery import last_written
from activelabel.training.runs.store import RunStore


def test_recover_marks_interrupted(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running")
    runner.recover()
    assert store.get(n)["status"] == "failed" and store.get(n)["error"] == "interrupted"
    assert store.get(n)["error_code"] == "server_restarted"


def test_recover_drops_the_checkpoints_of_a_grid_it_never_resumes_and_keeps_those_of_a_single_run(setup):
    """#1934: an interrupted grid kept a 45 MB ``last.pt`` nobody could resume from."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    grid, single = new_run(state), new_run(state)
    store.update(grid, status="running", children=[{"id": "c1", "status": "running"}])
    store.update(single, status="running")
    for folder in (store.path(grid), store.path(grid) / "c1", store.path(single)):
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "last.pt").write_bytes(b"x")
    (store.path(grid) / "best.pt").write_bytes(b"x")
    runner.recover()
    assert not list(store.path(grid).rglob("last.pt")) and (store.path(grid) / "best.pt").exists()
    assert (store.path(single) / "last.pt").exists()  # a single run resumes from it (#1931)


def test_recover_stops_a_worker_left_running_before_removing_its_folder(setup):
    """#812: after a crash the worker kept running and recover() deleted its folder under it."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running")
    folder = runner.tmp_root / f"r{n}-left"
    folder.mkdir(parents=True)
    worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], cwd=folder)
    try:
        orphans.record_worker(worker, folder)
        marker = json.loads((folder / orphans.MARKER).read_text(encoding="utf-8"))
        marker["server"]["started"] -= 3600  # the server that started it ended (crash)
        (folder / orphans.MARKER).write_text(json.dumps(marker), encoding="utf-8")
        runner.recover()
        assert worker.wait(5) is not None  # stopped, so resuming never puts two workers on one device
        assert not folder.exists() and store.get(n)["error"] == "interrupted"
    finally:
        if worker.poll() is None:
            worker.kill()
        worker.wait()


def test_recover_leaves_alone_the_worker_of_another_live_server(setup):
    """#846: a second server on the same workspace killed the running training of the first."""
    _, _, runner = setup
    folder = runner.tmp_root / "r8-live"
    folder.mkdir(parents=True)
    worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], cwd=folder)
    try:
        orphans.record_worker(worker, folder)  # started by this process, which is alive
        runner.recover()
        assert worker.poll() is None and folder.exists()
    finally:
        worker.kill()
        worker.wait()


def test_recover_keeps_the_folder_of_a_worker_it_could_not_stop(setup, monkeypatch):
    _, _, runner = setup
    folder = runner.tmp_root / "r9-left"
    folder.mkdir(parents=True)
    tried = []
    monkeypatch.setattr(orphans, "free_folder", lambda path: tried.append(path) or False)
    runner.recover()
    assert folder in tried  # it was tried, and the folder it could not free is still there
    assert folder.exists()


def test_recover_queues_again_in_the_saved_order_across_projects(setup, fresh, tmp_path):
    client, state, _ = setup
    created = client.post("/api/projects", json={"name": "Q", "task": "classification", "classes": ["a"]})
    assert created.status_code < 300
    a1, a2, a3 = (new_run_on(state, "auto") for _ in range(3))
    b1 = new_run_on(state, "auto", project=2)
    done = new_run_on(state, "auto")
    RunStore(state.store.dir(1)).update(done, status="done")
    saved = [
        {"id": "x1", "project_id": 2, "kind": "training", "status": "queued", "params": {"number": b1}},
        {"id": "x2", "project_id": 1, "kind": "analyze", "status": "queued", "params": {"k": 1}},
        {"id": "x3", "project_id": 1, "kind": "training", "status": "running", "params": {"number": a1}},
        {"id": "x4", "project_id": 1, "kind": "training", "status": "queued", "params": {"number": a2}},
        {"id": "x5", "project_id": 1, "kind": "training", "status": "queued", "params": {"number": done}},
        {"id": "x6", "project_id": 1, "kind": "training", "status": "queued", "params": {"number": 999}},
        {"id": "x7", "project_id": 1, "kind": "training", "status": "queued", "params": {}},
    ]
    queue = tmp_path / "queue.json"
    queue.write_text(json.dumps({"jobs": saved}), encoding="utf-8")
    runner = fresh(Scheduler(queue))
    calls: list = []
    restored: list = []
    runner.enqueue = Recorder(calls, "training")
    runner.recover({"analyze": restored.append})
    # file order first (b1, then a2), then what the file does not list, oldest first (a1, a3)
    assert calls == [("training", 2, b1), ("training", 1, a2), ("training", 1, a1), ("training", 1, a3)]
    assert [e["id"] for e in restored] == ["x2"]  # the rest of the app queues its own jobs again
    # the running job, and the queued one that nothing can queue again (a damaged entry), are listed
    assert [e["id"] for e in runner.scheduler.snapshot()["interrupted"]] == ["x3", "x7"]


def test_recover_lists_a_saved_job_nobody_restores_as_interrupted(setup, fresh, tmp_path, caplog):
    saved = [{"id": "s1", "project_id": 1, "kind": "sync_apply", "status": "queued", "params": {}}]
    queue = tmp_path / "queue.json"
    queue.write_text(json.dumps({"jobs": saved}), encoding="utf-8")
    runner = fresh(Scheduler(queue))
    with caplog.at_level("WARNING"):
        runner.recover({})
    (entry,) = runner.scheduler.snapshot()["interrupted"]
    assert (entry["id"], entry["status"], entry["kind"]) == ("s1", "interrupted", "sync_apply")
    assert "s1" in caplog.text


def test_a_job_left_running_is_kept_in_the_history_as_a_failure_and_a_training_is_not(setup, fresh, tmp_path):
    saved = [
        {"id": "p1", "project_id": 1, "kind": "preannotate", "status": "running", "params": {"number": 1}},
        {"id": "t1", "project_id": 1, "kind": "training", "status": "running", "params": {"number": 1}},
        {"id": "q1", "project_id": 1, "kind": "sync_apply", "status": "queued", "params": {}},
    ]
    queue = tmp_path / "queue.json"
    queue.write_text(json.dumps({"jobs": saved}), encoding="utf-8")
    history = JobHistory(tmp_path / "history.jsonl")
    runner = fresh(Scheduler(queue))
    runner._jobs.history = history
    runner.recover({})
    (entry,) = history.list()  # the training is a run of the project; the queued job was never started
    assert (entry["id"], entry["kind"], entry["status"]) == ("p1", "preannotate", "failed")
    assert (entry["error"], entry["error_code"]) == ("interrupted", "server_restarted")
    assert entry["params"] == {"number": 1}


def test_recover_without_a_queue_file_queues_every_queued_run_oldest_first(setup, fresh):
    _, state, _ = setup
    runs = [new_run_on(state, "auto") for _ in range(3)]
    runner = fresh()
    calls: list = []
    runner.enqueue = Recorder(calls, "training")
    runner.recover()
    assert calls == [("training", 1, n) for n in runs]


def test_a_failing_requeue_does_not_stop_the_others(setup, fresh):
    _, state, _ = setup
    first, second = new_run_on(state, "auto"), new_run_on(state, "auto")
    runner = fresh()
    calls: list = []
    runner.enqueue = Recorder(calls, "training", fail=True)
    runner.recover()
    assert calls == [("training", 1, first), ("training", 1, second)]


def test_queued_preannotations_and_exports_are_queued_again_and_running_ones_are_interrupted(setup, fresh):
    client, state, runner = setup
    model = finished_model(client, state, runner)
    pre = PreannotationStore(state.store.dir(1))
    queued_pre = pre.create(model=model, task=1, device="cpu")["number"]
    running_pre = pre.create(model=model, task=1, device="cpu", status="running")["number"]
    models = ModelStore(state.store.dir(1))
    models.set_export(model, "onnx", status="queued")
    models.set_export(model, "other", status="running")
    again = fresh()
    calls: list = []
    again.enqueue_preannotation = Recorder(calls, "preannotate")
    again._submit_export = Recorder(calls, "export")
    again.recover()
    assert calls == [("preannotate", 1, queued_pre), ("export", 1, model, "onnx")]
    assert pre.get(queued_pre)["status"] == "queued"  # not failed: it goes back in line
    assert pre.get(running_pre)["status"] == "failed" and pre.get(running_pre)["error"] == "interrupted"
    assert pre.get(running_pre)["error_code"] == "server_restarted"
    exports = models.get(model)["exports"]
    assert exports["onnx"]["status"] == "queued" and exports["other"]["status"] == "failed"
    assert exports["other"]["error"] == "interrupted" and exports["other"]["error_code"] == "server_restarted"


def test_a_queued_preannotation_and_export_submit_their_jobs_on_the_right_lane(setup, fresh):
    client, state, runner = setup
    model = finished_model(client, state, runner)
    pre = PreannotationStore(state.store.dir(1))
    number = pre.create(model=model, task=1, device="cpu")["number"]
    ModelStore(state.store.dir(1)).set_export(model, "onnx", status="queued")
    again = fresh()
    hold = Hold()
    again._jobs.submit(1, "hold", hold, device="cpu")  # keeps the cpu lane busy: nothing below starts
    assert hold.started.wait(2)
    again.recover()
    kinds = {j.kind: j for j in again._jobs.list(1)}
    assert kinds["preannotate"].device == "cpu" and kinds["preannotate"].params == {"number": number}
    assert kinds["export"].device == "cpu" and kinds["export"].params == {"number": model, "format": "onnx"}
    assert kinds["preannotate"].status == QUEUED and kinds["export"].status == QUEUED
    hold.release.set()


def test_recover_composite_children_and_current(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"score": [0.1, 0.2, 0.3]})
    store.update(
        n,
        status="running",
        current="c2",
        children=[
            {"id": "c1", "status": "done"},
            {"id": "c2", "status": "running"},
            {"id": "c3", "status": "queued"},
        ],
    )
    runner.recover()
    run = store.get(n)
    assert run["status"] == "failed" and run["error"] == "interrupted" and run["current"] is None
    assert run["error_code"] == "server_restarted"
    assert [c["status"] for c in run["children"]] == ["done", "failed", "skipped"]  # c3 never started
    assert run["children"][1]["error"] == "interrupted"
    assert run["children"][1]["error_code"] == "server_restarted" and "error" not in run["children"][2]


def test_recover_never_raises(setup, caplog):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running")
    broken = new_run(state)
    (store.path(broken) / "run.json").write_text("{not json")
    runner._project_ids = lambda: [1, 99]  # project 99 has no folder at all
    runner.recover()
    assert store.get(n)["status"] == "failed"

    runner._project_ids = Raises(RuntimeError("no list"))
    runner.recover()  # nothing to recover, nothing raised
    assert "Could not list the projects" in caplog.text


def test_recover_removes_leftovers_even_read_only(setup):
    _, _, runner = setup
    leftover = runner.tmp_root / "r1-xyz" / "sub"
    leftover.mkdir(parents=True)
    locked = leftover / "weights.bin"
    locked.write_text("x")
    os.chmod(locked, stat.S_IREAD)
    stray = runner.tmp_root / "stray.txt"
    stray.write_text("y")
    runner.recover()
    assert tmp_dirs(runner) == []


def test_recover_survives_failing_cleanup(setup, monkeypatch):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running")
    runner.tmp_root.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(type(runner.tmp_root), "iterdir", Raises(PermissionError("denied")))
    runner.recover()
    assert store.get(n)["status"] == "failed"


def test_with_auto_resume_a_single_run_goes_on_first_and_once_per_epoch_it_reached(
    resumable, fresh, tmp_path
):
    """#3436: a run a restart cut goes on from its checkpoint, in its place in the saved queue.

    A second cut at the same epoch leaves it interrupted, and a run with nothing to go on from stays so too.
    """
    _, state, runner = resumable
    store, n = crashed_run(state, runner)
    bare = new_run(state)
    waiting = new_run(state)
    for number in (n, bare):
        store.update(number, status="running")
    saved = [
        {"id": "w", "project_id": 1, "kind": "training", "status": "queued", "params": {"number": waiting}},
        {"id": "r", "project_id": 1, "kind": "training", "status": "running", "params": {"number": n}},
    ]
    queue = tmp_path / "queue.json"
    queue.write_text(json.dumps({"jobs": saved}), encoding="utf-8")
    again = fresh(Scheduler(queue))
    calls: list = []
    again.enqueue = Recorder(calls, "training")
    again.recover({}, auto=True)
    assert calls == [("training", 1, waiting), ("training", 1, n)]
    run = store.get(n)
    assert run["status"] == QUEUED and run["resume"] is True and run["error_code"] == ""
    assert run["resumes"][-1]["auto"] is True and run["resumes"][-1]["from_epoch"] == 2
    assert store.get(bare)["error_code"] == "server_restarted"  # no checkpoint: Resume by hand only
    store.update(n, status="running")  # cut again before it finished another epoch
    third = fresh()
    third.enqueue = Recorder(calls := [], "training")
    third.recover({}, auto=True)
    assert calls == [("training", 1, waiting)] and store.get(n)["status"] == "failed"


def test_without_auto_resume_a_run_left_running_stays_interrupted(resumable, fresh):
    _, state, runner = resumable
    store, n = crashed_run(state, runner)
    store.update(n, status="running")
    again = fresh()
    again.enqueue = Recorder(calls := [], "training")
    again.recover()
    assert calls == [] and store.get(n)["error_code"] == "server_restarted"


def test_with_auto_resume_a_preannotation_and_an_analysis_left_running_go_on(setup, fresh, tmp_path):
    """#3436: the pre-annotation goes on with the images left; the analysis is queued again."""
    client, state, runner = setup
    model = finished_model(client, state, runner)
    pre = PreannotationStore(state.store.dir(1))
    running_pre = pre.create(model=model, task=1, device="cpu", status="running")["number"]
    saved = [
        {
            "id": "p",
            "project_id": 1,
            "kind": "preannotate",
            "status": "running",
            "params": {"number": running_pre},
        },
        {"id": "a", "project_id": 1, "kind": "analyze", "status": "running", "params": {"recompute": True}},
    ]
    queue = tmp_path / "queue.json"
    queue.write_text(json.dumps({"jobs": saved}), encoding="utf-8")
    history = JobHistory(tmp_path / "history.jsonl")
    again = fresh(Scheduler(queue))
    again._jobs.history = history
    again.enqueue_preannotation = Recorder(calls := [], "preannotate")
    restored: list = []
    again.recover({"analyze": restored.append}, auto=True)
    assert calls == [("preannotate", 1, running_pre)] and [e["id"] for e in restored] == ["a"]
    run = pre.get(running_pre)
    assert run["status"] == QUEUED and run["resumes"] == [{**run["resumes"][0], "from": 0, "auto": True}]
    assert history.list() == []  # nothing was lost: no interrupted line in the Activity


def _grid_cut_in_its_second_training(state, runner):
    """A grid of two trainings as a restart leaves it: c1 finished, c2 cut after its epoch 2."""
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"score": [0.3, 0.9]})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    c2 = store.path(n) / "c2"
    (c2 / "last.pt").write_text(json.dumps({"epoch": 2}))
    rows = (c2 / "metrics.jsonl").read_text().splitlines()
    (c2 / "metrics.jsonl").write_text("\n".join(rows[:2]) + "\n")
    store.update_child(n, 1, status="running", checkpoint_epoch=2, epoch=2, finished=None)
    store.update(n, status="running")
    return store, n


def test_with_auto_resume_a_grid_keeps_its_finished_trainings_and_the_cut_one_goes_on(resumable):
    """#3436: after a restart, a grid's finished child stays as it was and the cut one goes on from its
    checkpoint, once per point the grid reached."""
    _, state, runner = resumable
    store, n = _grid_cut_in_its_second_training(state, runner)
    c1 = store.get(n)["children"][0]
    runner.recover({}, auto=True)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert run["resumes"][-1] == {**run["resumes"][-1], "auto": True, "from_epoch": 5}  # 3 of c1 + 2 of c2
    assert run["children"][0] == c1  # not trained again
    assert run["children"][1]["status"] == "done" and run["children"][1]["error_code"] == ""
    log = (store.path(n) / "log.txt").read_text()
    assert log.count("== c1") == 1 and "resumed after epoch 2" in log
    epochs = [
        json.loads(r)["epoch"] for r in (store.path(n) / "c2" / "metrics.jsonl").read_text().splitlines()
    ]
    assert epochs == [1, 2, 3]


def test_a_grid_cut_again_at_the_same_point_stays_interrupted_and_drops_its_checkpoints(resumable, fresh):
    """#3436: a grid that stops the server each time is resumed by itself once per point it reached."""
    _, state, runner = resumable
    store, n = _grid_cut_in_its_second_training(state, runner)
    store.update(n, resumes=[{"auto": True, "from_epoch": 5}])
    again = fresh()
    again.enqueue = Recorder(calls := [], "training")
    again.recover({}, auto=True)
    assert calls == [] and store.get(n)["error_code"] == "server_restarted"
    assert not list(store.path(n).rglob("last.pt"))


def _stopped_by_closing(runner, store, n):
    """Close the app while run ``n`` holds after its first checkpoint; returns the run as it was left."""
    wait_for(lambda: store.get(n).get("checkpoint_epoch") == 1 or _child_kept(store, n))
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training"]
    runner.shutdown()
    wait_for(lambda: job.status == "cancelled" and tmp_dirs(runner) == [])
    return store.get(n)


def _child_kept(store, n):
    children = store.get(n).get("children") or []
    return bool(children) and children[0].get("checkpoint_epoch") == 1


def test_with_auto_resume_a_run_the_app_stopped_by_closing_goes_on_at_the_next_start(resumable, fresh):
    """#3829: Ctrl+C (a graceful stop) leaves the run as a crash does, and it goes on from its checkpoint."""
    _, state, runner = resumable
    store = RunStore(state.store.dir(1))
    n = new_run(state, hold=True)
    runner.enqueue(1, n)
    left = _stopped_by_closing(runner, store, n)
    assert left["status"] == "running" and not left.get("error_code")
    again = fresh()
    again._scripts = runner._scripts
    again.recover({}, auto=True)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert run["resumes"][-1]["auto"] is True and run["resumes"][-1]["from_epoch"] == 1
    epochs = [json.loads(r)["epoch"] for r in (store.path(n) / "metrics.jsonl").read_text().splitlines()]
    assert epochs == [1, 2, 3]  # the first epoch is not trained again


def test_with_auto_resume_a_grid_the_app_stopped_by_closing_goes_on_with_all_its_trainings(resumable, fresh):
    """#3829: closing the app no longer cancels the trainings of a grid that had not started."""
    _, state, runner = resumable
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"score": [0.3, 0.9]}, params={"hold": True})
    runner.enqueue(1, n)
    left = _stopped_by_closing(runner, store, n)
    assert left["status"] == "running"
    assert [c["status"] for c in left["children"]] == ["running", "queued"]
    again = fresh()
    again.enqueue = Recorder(calls := [], "training")
    again.recover({}, auto=True)
    run = store.get(n)
    assert calls == [("training", 1, n)] and run["status"] == QUEUED and run["resume"] is True
    assert [c["status"] for c in run["children"]] == ["failed", "skipped"]
    assert (store.path(n) / "c1" / "last.pt").exists()  # the cut training goes on from it


def test_with_auto_resume_a_preannotation_the_app_stopped_by_closing_goes_on(setup, fresh, tmp_path):
    """#3829: a graceful stop writes the waiting chunk and leaves the pre-annotation for the next start."""
    client, state, runner = setup
    (tmp_path / "predict.py").write_text(FAKE_PREDICT)
    model = finished_model(client, state, runner)
    annotations = load_annotations(state.store.dir(1))
    for image_id in sorted(annotations.images)[:3]:
        del annotations.images[image_id]
    save_annotations(state.store.dir(1), annotations)
    task = client.get("/api/projects/1/preannotations").json()["tasks"][0]["id"]
    pre = PreannotationStore(state.store.dir(1))
    n = pre.create(model=model, task=task, scope="unlabeled", threshold=0.5, device="slow")["number"]
    runner.enqueue_preannotation(1, n)
    wait_for(lambda: pre.get(n).get("done") == 1)
    runner.shutdown()
    left = wait_for(lambda: (r := pre.get(n)).get("counts") and r)
    assert left["status"] == "running" and sum(left["counts"].get(k) or 0 for k in ("images", "empty")) == 1
    again = fresh()
    again.enqueue_preannotation = Recorder(calls := [], "preannotate")
    again.recover({}, auto=True)
    assert calls == [("preannotate", 1, n)] and pre.get(n)["status"] == QUEUED


def _preannotation_cut_again(state, counts):
    """A pre-annotation a restart already resumed from 2 images, running again with these counts."""
    pre = PreannotationStore(state.store.dir(1))
    n = pre.create(model=1, task=1, scope="unlabeled", status="running")["number"]
    pre.update(n, counts=counts, resumes=[{"at": "2026-01-01T10:00:00+00:00", "from": 2, "auto": True}])
    return pre, n


@pytest.mark.parametrize("step", ["marks", "labels"])
def test_4554_auto_resume_counts_a_chunk_the_run_record_never_took_in(setup, fresh, step):
    """The only chunk of the attempt was kept with the marks (or only its labels): the run still goes on."""
    _, state, _ = setup
    pre, n = _preannotation_cut_again(state, {"images": 2})
    project_dir = state.store.dir(1)
    sig = marks.signature(1, {}, None, None)
    if step == "marks":
        marks.record(project_dir, sig, {"x": False}, run=n, counts={"images": 2, "empty": 1})
    else:  # its labels were written, then the process died before the marks
        annotations = load_annotations(project_dir)
        image = sorted(annotations.images)[0]
        labels = {image: annotations.images[image]}
        marks.begin(project_dir, sig, {image: False}, n, {"images": 2, "empty": 1}, labels)
    again = fresh()
    again.enqueue_preannotation = Recorder(calls := [], "preannotate")
    again.recover({}, auto=True)
    run = pre.get(n)
    assert calls == [("preannotate", 1, n)] and run["status"] == QUEUED
    assert run["counts"] == {"images": 2, "empty": 1} and run["resumes"][-1]["from"] == 3


def test_4554_a_preannotation_cut_again_at_the_same_point_stays_interrupted(setup, fresh):
    _, state, _ = setup
    pre, n = _preannotation_cut_again(state, {"images": 2})
    again = fresh()
    again.enqueue_preannotation = Recorder(calls := [], "preannotate")
    again.recover({}, auto=True)
    assert calls == [] and pre.get(n)["status"] == "failed"


def test_a_run_cut_by_a_stop_of_the_server_ends_when_it_last_wrote(setup):
    """#4525: a server down for two days does not add two days to the run's duration."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running", started="2026-01-01T10:00:00+00:00", phase="training")
    folder = store.path(n)
    (folder / "log.txt").write_text("epoch 1\n", encoding="utf-8")
    cut = datetime(2026, 1, 1, 10, 30, tzinfo=UTC).timestamp()
    for name in ("run.json", "log.txt"):
        os.utime(folder / name, (cut, cut))
    runner.recover()
    assert store.get(n)["finished"] == "2026-01-01T10:30:00+00:00"
    assert last_written(folder / "gone")[:4].isdigit()  # no file to read: now
