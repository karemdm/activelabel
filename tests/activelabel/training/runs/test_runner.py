"""runner"""

import json
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest
from runner_cases import (  # noqa: F401  (pytest fixtures)
    Flag,
    Hold,
    LicensedEnv,
    Recorder,
    _broken_store,
    _deleted_run,
    add_own_model,
    check_done,
    child_weights,
    composite,
    crashed_run,
    detection_version,
    finished_model,
    fresh,
    new_run,
    new_run_on,
    record_progress,
    resumable,
    store_status,
    times_of,
)
from training_fakes import finished, tmp_dirs, wait_for

from activelabel.core.storage import now
from activelabel.datasets.store import DatasetStore
from activelabel.jobs.jobs import CANCELLED, QUEUED
from activelabel.jobs.scheduler import Scheduler
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment import orphans
from activelabel.training.environment.licences import LICENCES, LicenceNotAccepted, LicenceStore
from activelabel.training.environment.processes import RunnerError, worker_key
from activelabel.training.environment.setup import TrainingEnvError
from activelabel.training.models.own_models import new_card
from activelabel.training.models.store import ModelStore
from activelabel.training.runs import runner as queue_runner
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import failure_fields, warning_entry
from activelabel.training.runs.store import RunStore


def test_the_summary_takes_the_value_of_the_final_evaluation_when_it_measures_another_way(setup):
    """#1107: epochs scored one way (1.0 here) and the best weights evaluated another (0.7): one number."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    plain, evaluated = (
        new_run(state, epochs=2, score=0.7),
        new_run(state, epochs=2, score=0.7, map_source="coco"),
    )
    for n in (plain, evaluated):
        runner.enqueue(1, n)
        assert wait_for(finished(store, n))["status"] == "done"
    assert store.get(plain)["best"]["value"] == 1.0  # the worker's epoch value, as before
    assert store.get(evaluated)["best"] == {"epoch": 2, "value": 0.7}
    assert store.results(evaluated)["val"]["accuracy"] == 0.7


def test_the_start_of_a_run_is_after_the_environment_was_prepared(setup):
    """#1097: the first training of a workspace installs the environment; its duration must not count it."""
    _, state, runner = setup
    installed = []
    original = runner.environment.ensure

    def slow_install(packages, check, step):
        original(packages, check, step)
        time.sleep(1.2)
        installed.append(now())

    runner.environment.ensure = slow_install
    n = new_run(state, epochs=1)
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert run["started"] >= installed[0]


def test_success(setup):
    _, state, runner = setup
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert run["device"] == {"cuda": False, "torch": "2.0.0"}
    assert run["packages"] == {"pillow": "10.0", "torch": "2.0.0"}
    freeze = (store.path(n) / "environment.txt").read_text(encoding="utf-8")
    assert freeze.splitlines() == ["other==1", "Pillow==10.0", "torch==2.0.0"]  # the whole environment
    assert run["activelabel_version"] and run["best"]["epoch"] == 2 and run["epoch"] == 2
    assert [m["epoch"] for m in store.metrics(n)] == [1, 2]
    assert store.results(n)["best_epoch"] == 2
    val = len(DatasetStore(state.store.dir(1)).read(1)["parts"]["val"])
    assert run["alerts"] == ([{"code": "few_val_images", "params": {"n": val}}] if val < 10 else [])
    log = (store.path(n) / "log.txt").read_text()
    assert "hello" in log and "not json noise" in log
    assert run["setup"] == {"device": "cpu", "amp": False, "batch_size": 4} and "setup: " in log
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    assert "torch" in runner.environment.ensured[0] and "pillow" in runner.environment.ensured[0]
    seen = json.loads((store.path(n) / "env.json").read_text())
    assert seen["cwd"].startswith(str(runner.tmp_root))
    assert seen["env"]["TORCH_HOME"].startswith(seen["cwd"])
    assert {seen["env"][k] for k in ("TMPDIR", "TEMP", "TMP")} == {seen["cwd"]}
    assert seen["env"]["HF_HOME"].startswith(seen["cwd"]) and seen["env"]["PIP_CACHE_DIR"].startswith(
        seen["cwd"]
    )


def test_failure_cleans_up(setup):
    _, state, runner = setup
    n = new_run(state, fake="fail")
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["error"] == "boom"
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written


def test_yolo_run_needs_the_accepted_licence_before_anything_is_installed(setup):
    _, state, runner = setup
    runner.environment = LicensedEnv(runner.workspace)
    store = RunStore(state.store.dir(1))
    n = store.create(RunConfig(dataset=1, model="yolov8n"))["number"]
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["error_code"] == "licence_not_accepted"
    assert run["error_params"] == {"licence": "ultralytics", "name": "AGPL-3.0"}
    assert not hasattr(runner.environment, "ensured")
    LicenceStore(runner.workspace).accept("ultralytics")
    again = store.create(RunConfig(dataset=1, model="yolov8n"))["number"]
    runner.enqueue(1, again)
    run = wait_for(finished(store, again))
    assert (
        run["error_code"] != "licence_not_accepted"
    )  # past the licence: this classification version has no boxes
    assert runner.environment.ensured[0][0] == "ultralytics"


def test_grid_search_ranks_and_keeps_best_weights(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2}, grid={"score": [0.3, 0.9, 0.5]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [c["id"] for c in run["children"]] == ["c1", "c2", "c3"] and run["trainings"] == 3
    assert [c["values"] for c in run["children"]] == [{"score": 0.3}, {"score": 0.9}, {"score": 0.5}]
    assert all(c["status"] == "done" and c["best"]["epoch"] == 2 for c in run["children"])
    assert isinstance(run["alerts"], list)  # the alerts are those of the best child (see quality.py)
    assert (
        run["best_child"] == "c2"
        and run["best"] == {"epoch": 2, "value": 0.9, "best_fold_value": 0.9, "fold_epoch": "best"}
        and run["current"] is None
    )
    results = store.results(n)
    assert [r["combo"] for r in results["ranking"]] == [2, 3, 1] and results["best_combo"] == 2
    assert results["ranking"][0]["rank"] == 1 and results["ranking"][0]["std"] == 0.0
    assert (
        results["val"] == {"accuracy": 0.9} and results["metric"] == "accuracy" and "replicas" not in results
    )
    assert (store.path(n) / "best.pt").exists() and (store.path(n) / "last.pt").exists()
    assert not list(store.path(n).glob("c*/*.pt"))
    assert [m["epoch"] for m in store.metrics(n)] == [1, 2] == [m["epoch"] for m in store.metrics(n, "c1")]
    assert store.child_config(n, "c3").params == {"epochs": 2, "score": 0.5}
    assert store.child_config(n, "c3").mode == "single" and store.results(n, "c1")["val"]["accuracy"] == 0.3
    log = (store.path(n) / "log.txt").read_text()
    assert "== c1: score=0.3 ==" in log and "== c3: score=0.5 ==" in log
    assert len(runner.environment.ensured) == 1
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    child = client.get(f"/api/projects/1/runs/{n}/children/c3").json()
    assert child["values"] == {"score": 0.5} and child["config"]["params"]["score"] == 0.5
    assert [m["epoch"] for m in child["metrics"]] == [1, 2] and child["results"]["val"]["accuracy"] == 0.5
    assert client.get(f"/api/projects/1/runs/{n}/children/c9").status_code == 404
    assert client.get(f"/api/projects/1/runs/{n}/children/cx").status_code == 404
    detail = client.get(f"/api/projects/1/runs/{n}").json()
    assert detail["results"]["best_child"] == "c2" and len(detail["metrics"]) == 2


def test_all_folds_with_grid_mean_and_std(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, dataset=2, fold="all", mode="grid", grid={"score": [0.8, 0.4]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [(c["combo"], c["fold"]) for c in run["children"]] == [(1, 0), (1, 1), (2, 0), (2, 1)]
    results = store.results(n)
    top = results["ranking"][0]
    assert top["combo"] == 1 and top["children"] == ["c1", "c2"] and results["folds"] == 2
    assert top["mean"] == pytest.approx(0.805) and top["std"] == pytest.approx(0.005)
    assert run["best_child"] == "c2" and run["best"]["value"] == pytest.approx(0.805)
    folded = composite(state, dataset=2, fold="all")
    runner.enqueue(1, folded)
    run = wait_for(finished(store, folded))
    assert run["status"] == "done" and [c["fold"] for c in run["children"]] == [0, 1]
    assert run["children"][1]["values"] == {} and "fold 2" in (store.path(folded) / "log.txt").read_text()


def test_grid_child_failure(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["fail", "ok"]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and run["best_child"] == "c2"
    assert run["children"][0]["status"] == "failed" and run["children"][0]["error"] == "boom"
    assert store.results(n)["ranking"][-1]["mean"] is None
    n = composite(state, mode="grid", grid={"fake": ["fail"], "epochs": [1, 2]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and "Every training" in run["error"] and "boom" in run["error"]


def test_cancel_grid(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["sleep"], "epochs": [1, 2]})
    runner.enqueue(1, n)
    wait_for(lambda: (store.path(n) / "c1" / "metrics.jsonl").exists() and store.metrics(n, "c1"))
    assert store.get(n)["current"] == "c1" and store.get(n)["epoch"] == 1
    assert client.get(f"/api/projects/1/runs/{n}").json()["metrics"][0]["epoch"] == 1  # live child
    assert client.post(f"/api/projects/1/runs/{n}/cancel").json()["status"] == "cancelled"
    assert [c["status"] for c in store.get(n)["children"]] == ["cancelled", "cancelled"]
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written


def test_cancel_between_two_children(setup, monkeypatch):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["ok"], "epochs": [1, 2, 3]})
    real_train = runner._train

    def train_then_cancel(*args, **kwargs):
        real_train(*args, **kwargs)  # the first child ends normally...
        client.post(f"/api/projects/1/runs/{n}/cancel")  # ...and the run is cancelled before the next

    monkeypatch.setattr(runner, "_train", train_then_cancel)
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "cancelled"
    assert [c["status"] for c in run["children"]] == ["done", "cancelled", "cancelled"]
    wait_for(lambda: tmp_dirs(runner) == [])


def test_cancel_running(setup):
    client, state, runner = setup
    n = new_run(state, fake="sleep")
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.metrics(n))
    resp = client.post(f"/api/projects/1/runs/{n}/cancel")
    assert resp.status_code == 200 and resp.json()["status"] == "cancelled"
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written
    assert client.post("/api/projects/1/runs/99/cancel").status_code == 404
    assert client.post(f"/api/projects/1/runs/{n}/cancel").json()["status"] == "cancelled"


def test_one_at_a_time_and_queue_position(setup, tmp_path):
    _, state, runner = setup
    gate = tmp_path / "gate"
    first, second, third = (new_run(state, gate=str(gate)) for _ in range(3))
    for n in (first, second, third):
        runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.get(first)["status"] == "running" and store.metrics(first))
    assert store.get(second)["status"] == "queued" and store.get(second)["queue_position"] == 1
    assert store.get(third)["queue_position"] == 2
    runner.cancel(1, third)  # a queued run is cancelled without starting
    assert store.get(third)["status"] == "cancelled"
    gate.write_text("go")
    wait_for(lambda: store.get(second)["status"] == "done")
    assert store.get(first)["status"] == "done" and store.get(second)["queue_position"] is None
    t1 = json.loads((store.path(first) / "times.json").read_text())
    t2 = json.loads((store.path(second) / "times.json").read_text())
    assert t1[1] <= t2[1] and not (store.path(third) / "env.json").exists()
    assert store.get(second)["started"] >= store.get(first)["finished"]


def test_recover_marks_interrupted(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running")
    runner.recover()
    assert store.get(n)["status"] == "failed" and store.get(n)["error"] == "interrupted"
    assert store.get(n)["error_code"] == "server_restarted"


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
    monkeypatch.setattr(orphans, "free_folder", lambda path: False)
    runner.recover()
    assert folder.exists()


def test_jobs_carry_the_number_of_their_run(setup):
    client, state, runner = setup
    n = new_run(state)
    runner.enqueue(1, n)
    wait_for(lambda: store_status(state, n) == "done")
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training"]
    assert job.as_dict()["params"] == {"number": n}
    assert runner._jobs.submit(1, "analyze", lambda progress: {}).as_dict()["params"] == {}


def test_run_store_keeps_the_device_choice(setup):
    _, state, _ = setup
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=1, model="resnet18")
    assert store.create(config)["device_choice"] == "auto"
    assert store.create(config, "cpu")["device_choice"] == "cpu"
    assert store.get(2)["device_choice"] == "cpu"


def test_failures_and_warnings_keep_their_code_and_params():
    coded = RunnerError("no memory", "out_of_memory", {"smallest": 1})
    assert failure_fields(coded) == {
        "error": "no memory",
        "error_code": "out_of_memory",
        "error_params": {"smallest": 1},
    }
    assert failure_fields(ValueError("x")) == {"error": "x", "error_code": "", "error_params": {}}
    long = failure_fields(TrainingEnvError("too long", "path_too_long", path="C:/x", max=90))
    assert (long["error_code"], long["error_params"]) == ("path_too_long", {"path": "C:/x", "max": 90})
    licence = failure_fields(LicenceNotAccepted(LICENCES["ultralytics"]))
    assert (
        licence["error_code"] == "licence_not_accepted"
        and licence["error_params"]["licence"] == "ultralytics"
    )
    assert warning_entry({"message": "m", "code": "batch_halved", "params": {"from": 4, "to": 2}}) == {
        "code": "batch_halved",
        "params": {"from": 4, "to": 2},
        "message": "m",
    }
    assert warning_entry({"message": "m", "params": "bad"}) == {"code": "", "params": {}, "message": "m"}


def test_a_failed_run_resumes_from_its_checkpoint(resumable):
    client, state, runner = resumable
    store, n = crashed_run(state, runner)
    with (store.path(n) / "metrics.jsonl").open("a", encoding="utf-8") as f:
        f.write(json.dumps({"epoch": 3, "val_accuracy": 9.0}) + "\n")  # written after the checkpoint
    answer = client.post(f"/api/projects/1/runs/{n}/resume")
    assert answer.status_code == 200, answer.text
    assert answer.json()["resumes"][0]["from_epoch"] == 2 and answer.json()["error"] == ""
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and run["resume"] is False and run["checkpoint_epoch"] == 3
    assert [m["epoch"] for m in store.metrics(n)] == [1, 2, 3] and store.metrics(n)[-1]["val_accuracy"] < 1
    assert "checkpoint" not in store.metrics(n)[0]
    assert "resumed after epoch 2" in (store.path(n) / "log.txt").read_text()
    again = client.post(f"/api/projects/1/runs/{n}/resume")
    assert again.status_code == 409 and again.json()["code"] == "run_not_resumable"


def test_a_run_saved_before_the_schedule_rule_still_resumes(resumable):
    """#546: warmup/patience longer than the epochs is refused for new runs only, not on resume."""
    client, state, runner = resumable
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=3, warmup_epochs=5, patience=10, fake="crash")
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["checkpoint_epoch"] == 2
    answer = client.post(f"/api/projects/1/runs/{n}/resume")
    assert answer.status_code == 200, answer.text
    assert wait_for(finished(store, n))["status"] == "done"


def test_resume_is_refused_with_a_reason(resumable):
    client, state, runner = resumable
    store, n = crashed_run(state, runner)
    store.update(n, digest="another training")
    changed = client.post(f"/api/projects/1/runs/{n}/resume")
    assert changed.status_code == 409 and changed.json()["code"] == "resume_config_changed"
    old = new_run(state)  # a run that stopped before checkpoints existed
    store.update(old, status="failed")
    assert client.post(f"/api/projects/1/runs/{old}/resume").json()["code"] == "resume_no_checkpoint"
    folds = RunStore(state.store.dir(1)).create(RunConfig(dataset=2, model="resnet18", fold="all"))["number"]
    store.update(folds, status="cancelled")
    composite = client.post(f"/api/projects/1/runs/{folds}/resume")
    assert composite.status_code == 400 and composite.json()["code"] == "resume_composite"
    assert client.post("/api/projects/1/runs/99/resume").status_code == 404


def test_a_queued_resume_of_a_changed_training_fails_with_its_code(resumable):
    _, state, runner = resumable
    store, n = crashed_run(state, runner)
    store.update(n, status="queued", resume=True, digest="another training")
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["error_code"] == "resume_config_changed"


def test_tool_jobs_share_the_queue_and_unknown_ones_are_ignored(setup):
    _, _, runner = setup
    job_id = runner.enqueue_tool(1, "tool", lambda progress: {"ok": True}, {"what": "x"})
    job = wait_for(lambda: (j := runner.tool_job(job_id)) and j.status == "done" and j)
    assert job.kind == "tool" and job.result == {"ok": True} and job.params == {"what": "x"}
    assert runner.tool_job("unknown") is None
    runner.cancel_tool(1, "unknown", "embed")  # nothing queued, no process: nothing happens


def test_a_tool_waits_in_its_device_lane_and_the_queue_cancels_it_through_its_owner(setup):
    _, _, runner = setup
    hold, owner = Hold(), Flag()
    first = runner.enqueue_tool(1, "tool", hold, device="cuda:0")
    assert hold.started.wait(5) and runner.tool_job(first).device == "cuda:0"
    queued = runner.enqueue_tool(1, "tool", lambda p: None, device="cuda:0", on_cancel=owner)
    plain = runner.enqueue_tool(1, "tool", lambda p: None, device="cuda:0")
    assert runner.cancel_job(queued) and owner.calls == 1  # the owner cancels it (and records it)
    assert runner.cancel_job(plain) and runner.tool_job(plain).status == "cancelled"
    hold.release.set()
    wait_for(lambda: runner.tool_job(first).status == "done")
    done = runner.enqueue_tool(1, "tool", lambda p: None, device="cpu", on_cancel=owner)
    wait_for(lambda: runner.tool_job(done).status == "done")
    runner.enqueue_tool(1, "tool", lambda p: None, device="cpu")  # finished tools leave the cancel table
    assert done not in runner._tool_cancels


def test_a_tool_dropped_from_the_job_list_leaves_the_cancel_table_without_an_error(setup):
    """#811: a finished tool dropped by the job list (past its ``keep``) used to raise KeyError (500)."""
    _, _, runner = setup
    runner._jobs._keep = 1  # the list keeps 50 finished jobs; one makes the next submit drop the first tool
    done = runner.enqueue_tool(1, "tool", lambda p: None, device="cpu", on_cancel=Flag())
    wait_for(lambda: runner.tool_job(done).status == "done")
    later = runner.enqueue_tool(1, "tool", lambda p: None, device="cpu", on_cancel=Flag())
    assert runner.tool_job(done) is None and done not in runner._tool_cancels
    assert later in runner._tool_cancels


def test_two_runs_on_the_same_lane_never_overlap(setup, tmp_path):
    _, state, runner = setup
    runner._lane = lambda device: device
    gate = tmp_path / "gate"
    first, second = (new_run_on(state, "cuda:0", gate=str(gate)) for _ in range(2))
    for n in (first, second):
        runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.get(first)["status"] == "running" and store.metrics(first))
    time.sleep(0.2)
    assert store.get(second)["status"] == "queued"
    gate.write_text("go")
    wait_for(finished(store, second))
    assert times_of(store, first)[1] <= times_of(store, second)[0]


def test_runs_on_different_lanes_overlap(setup, tmp_path):
    _, state, runner = setup
    runner._lane = lambda device: device
    gate = tmp_path / "gate"
    gpu, cpu = new_run_on(state, "cuda:0", gate=str(gate)), new_run_on(state, "cpu", gate=str(gate))
    for n in (gpu, cpu):
        runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: all(store.get(n)["status"] == "running" and store.metrics(n) for n in (gpu, cpu)))
    gate.write_text("go")
    wait_for(finished(store, gpu))
    wait_for(finished(store, cpu))
    a, b = times_of(store, gpu), times_of(store, cpu)
    assert a[0] < b[1] and b[0] < a[1]  # each started before the other ended


def test_the_queue_position_is_counted_inside_the_lane_of_the_run(setup, tmp_path):
    _, state, runner = setup
    runner._lane = lambda device: device
    gate = tmp_path / "gate"
    store = RunStore(state.store.dir(1))
    g1, c1 = new_run_on(state, "cuda:0", gate=str(gate)), new_run_on(state, "cpu", gate=str(gate))
    for n in (g1, c1):
        runner.enqueue(1, n)
    wait_for(lambda: all(store.get(n)["status"] == "running" for n in (g1, c1)))
    g2, c2, g3 = (new_run_on(state, d, gate=str(gate)) for d in ("cuda:0", "cpu", "cuda:0"))
    for n in (g2, c2, g3):
        runner.enqueue(1, n)
    assert [store.get(n)["queue_position"] for n in (g2, c2, g3)] == [1, 1, 2]
    runner.cancel(1, g2)  # the one behind it moves up
    wait_for(lambda: store.get(g3)["queue_position"] == 1)
    gate.write_text("go")
    for n in (g1, c1, c2, g3):
        wait_for(finished(store, n))
    assert store.get(g3)["queue_position"] is None


def test_auto_is_the_lane_of_the_first_gpu_else_the_cpu(fresh):
    runner = fresh()
    runner.environment.gpu_count = lambda: 2
    assert runner._auto_lane("auto") == "cuda:0" and runner._auto_lane("cuda:1") == "cuda:1"
    runner.environment.gpu_count = lambda: 0  # looked up only once
    assert runner._auto_lane("") == "cuda:0"
    other = fresh()
    other.environment.gpu_count = lambda: 0
    other.environment.mps_hint = lambda: False
    assert other._auto_lane("auto") == "cpu" and other._auto_lane("cpu") == "cpu"


def test_the_job_of_a_run_waits_on_the_lane_of_its_device(setup, tmp_path):
    _, state, runner = setup
    runner._lane = lambda device: device
    gate = tmp_path / "gate"
    n = new_run_on(state, "cuda:1", gate=str(gate))
    runner.enqueue(1, n)
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training"]
    assert job.device == "cuda:1"
    gate.write_text("go")
    wait_for(finished(RunStore(state.store.dir(1)), n))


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


def test_a_run_interrupted_with_a_checkpoint_can_be_resumed(resumable):
    client, state, runner = resumable
    store, n = crashed_run(state, runner)
    store.update(n, status="running", error="", checkpoint_epoch=2)
    runner.recover()
    run = store.get(n)
    assert run["status"] == "failed" and run["error"] == "interrupted"
    answer = client.post(f"/api/projects/1/runs/{n}/resume")
    assert answer.status_code == 200, answer.text
    assert wait_for(finished(store, n))["status"] == "done"


def test_shutdown_during_a_training_records_it_as_interrupted(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state, fake="sleep")
    runner.enqueue(1, n)
    wait_for(lambda: store.metrics(n))
    runner.shutdown()
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["error"] == "interrupted"
    wait_for(lambda: tmp_dirs(runner) == [])


def test_cancel_job_of_a_running_and_of_a_queued_training(setup, tmp_path):
    _, state, runner = setup
    gate = tmp_path / "gate"
    store = RunStore(state.store.dir(1))
    first, second = (new_run(state, gate=str(gate)) for _ in range(2))
    for n in (first, second):
        runner.enqueue(1, n)
    wait_for(lambda: store.get(first)["status"] == "running" and store.metrics(first))
    assert runner.cancel_job(runner._job_ids[(1, second)]) is True
    assert store.get(second)["status"] == "cancelled"
    assert runner.cancel_job(runner._job_ids[(1, first)]) is True
    assert wait_for(finished(store, first))["status"] == "cancelled"


def test_cancel_job_of_a_queued_preannotation_and_export(setup):
    _, state, runner = setup
    hold = Hold()
    runner._jobs.submit(1, "hold", hold, device="cpu")
    assert hold.started.wait(2)
    pre = PreannotationStore(state.store.dir(1))
    number = pre.create(model=1, task=1, device="cpu")["number"]
    runner.enqueue_preannotation(1, number)
    (pre_job,) = [j for j in runner._jobs.list(1) if j.kind == "preannotate"]
    assert runner.cancel_job(pre_job.id) is True
    assert pre.get(number)["status"] == "cancelled"
    runner._submit_export(1, 5, "onnx")
    (export_job,) = [j for j in runner._jobs.list(1) if j.kind == "export"]
    assert runner.cancel_job(export_job.id) is True
    assert export_job.status == CANCELLED
    hold.release.set()


def test_cancel_job_of_an_unknown_job_is_false(setup):
    _, _, runner = setup
    assert runner.cancel_job("nothing") is False


@pytest.mark.parametrize("fake", ["ok", "fail"])
def test_downloaded_weights_are_deleted_and_recorded(setup, fake):
    _, state, runner = setup
    n = new_run(state, epochs=2, download=64, fake=fake)
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(finished(store, n))
    run = wait_for(lambda: store.get(n) if store.get(n).get("downloads") else None)
    assert run["downloads"] == {
        "files": [
            {"name": "torch/hub/checkpoints/fake-backbone.pth", "bytes": 64},
            {"name": "yolo-fake.pt", "bytes": 64},
        ],
        "bytes": 128,
        "deleted": True,
    }
    assert tmp_dirs(runner) == []
    if fake == "ok":  # the trained weights stay in the run's own folder
        assert (store.path(n) / "best.pt").exists() and (store.path(n) / "last.pt").exists()


def test_a_grid_downloads_the_pretrained_weights_once_for_all_its_children(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2, "download": 64}, grid={"score": [0.3, 0.9, 0.5]})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    run = wait_for(lambda: store.get(n) if store.get(n).get("downloads") else None)
    # one copy in the run's cache, not one per child (c1/torch/..., c2/torch/...)
    assert [f["name"] for f in run["downloads"]["files"]] == [
        "torch/hub/checkpoints/fake-backbone.pth",
        "yolo-fake.pt",
    ]
    assert run["downloads"]["bytes"] == 128 and run["downloads"]["deleted"] is True
    cwds = {json.loads((store.path(n) / c / "env.json").read_text())["cwd"] for c in ("c1", "c2", "c3")}
    assert len(cwds) == 1  # every child works in the run's temporary folder
    assert tmp_dirs(runner) == []


def test_cancelled_run_deletes_its_downloads(setup):
    _, state, runner = setup
    n = new_run(state, download=8, fake="sleep")
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.get(n)["status"] == "running" and store.get(n).get("epoch"))
    runner.cancel(1, n)
    run = wait_for(lambda: store.get(n) if store.get(n).get("downloads") else None)
    assert run["status"] == "cancelled" and run["downloads"]["deleted"] is True
    assert run["downloads"]["bytes"] == 16 and tmp_dirs(runner) == []


def test_record_downloads_survives_a_deleted_run_or_a_failing_write(tmp_path, caplog):
    for update in (_deleted_run, _broken_store):
        tmp = tmp_path / update.__name__
        tmp.mkdir()
        queue_runner.TrainingRunner._record_downloads(update, tmp)
        assert not tmp.exists()
    assert "Could not record the downloads" in caplog.text


def test_the_predictor_of_an_own_model_that_is_not_ready_is_refused(setup):
    _, state, runner = setup
    number = add_own_model(state, {"a": "a"})
    with pytest.raises(RunnerError, match=r"not ready to pre-annotate \(check\)"):
        runner.predictor(1, number)


def test_the_check_of_an_own_model_may_use_it_before_it_is_ready(setup):
    _, state, runner = setup
    number = add_own_model(state)  # no mapping, no check
    predictor = runner.predictor(1, number, checking=True)
    assert predictor.checking and predictor.kind == "classification" and predictor.removed == []
    assert predictor.model.id == "resnet18" and predictor.public is None
    assert predictor.card["categories"] == ["a", "b"] and "torch" in predictor.packages


def test_an_own_model_that_is_ready_is_a_predictor(setup):
    _, state, runner = setup
    number = add_own_model(state, {"a": "a", "b": "b"}, categories=["a", "b"])
    check_done(state, number)
    predictor = runner.predictor(1, number)
    assert predictor.checking is False and predictor.removed == []


def test_an_own_model_tells_the_classes_the_project_lost(setup):
    _, state, runner = setup
    number = add_own_model(state, {"a": "a", "b": "gone"})
    check_done(state, number)
    assert runner.predictor(1, number).removed == ["gone"]
    ModelStore(state.store.dir(1)).update(number, mapping={"a": "x", "b": "y"}, classes=["x", "y"])
    with pytest.raises(RunnerError, match="None of the classes"):
        runner.predictor(1, number)


def test_an_own_model_of_another_kind_than_the_project_is_refused(setup):
    _, state, runner = setup
    number = add_own_model(state)
    state.store.update(1, task="detection")
    with pytest.raises(RunnerError, match="the project is now"):
        runner.predictor(1, number, checking=True)


def test_an_own_oriented_box_model_needs_a_segmentation_project(setup):
    _, state, runner = setup
    number = add_own_model(state, format="ultralytics", file="weights.pt", model="", task_kind="obb")
    state.store.update(1, task="detection")
    with pytest.raises(RunnerError) as refused:
        runner.predictor(1, number, checking=True)
    assert refused.value.code == "own_model_obb_project"
    state.store.update(1, task="segmentation")
    assert runner.predictor(1, number, checking=True).kind == "obb"


def test_a_tool_process_error_keeps_its_code(setup, tmp_path):
    """The prediction worker's ``error`` event may carry a code: the failure keeps it (#728)."""
    _, _, runner = setup
    event = {
        "event": "error",
        "message": "oriented boxes",
        "code": "own_model_obb_project",
        "params": {"n": 1},
    }
    cmd = [sys.executable, "-c", f"print({json.dumps(json.dumps(event))})"]
    progress = SimpleNamespace(check=lambda: None, update=lambda *a, **k: None)
    with pytest.raises(RunnerError) as failed:
        runner._run_export(1, 0, "predict", cmd, tmp_path, tmp_path / "p.log", progress, None, "prediction")
    assert (str(failed.value), failed.value.code, failed.value.params) == (
        "oriented boxes",
        "own_model_obb_project",
        {"n": 1},
    )


def test_the_spec_of_an_own_checkpoint_rebuilds_its_architecture(setup):
    _, state, runner = setup
    number = add_own_model(state, {"a": "a"})
    predictor = runner.predictor(1, number, checking=True)
    items = [{"id": "i", "path": "p"}]
    spec = runner.prediction_spec(predictor, items, {"confidence": 0.3}, None, "cpu")
    own = spec["own"]
    assert spec["model"] == f"m{number}" and spec["items"] == items and "public" not in spec
    assert (own["format"], own["task"], own["categories"]) == ("checkpoint", "classification", ["a", "b"])
    assert own["path"].endswith("weights.pt") and own["hub"] is None
    assert own["worker"] == "fake_worker"
    assert own["build"]["model"] == "resnet18" and own["build"]["family"] == "torchvision"
    assert own["build"]["start"] == "scratch" and own["build"]["params"]["image_size"] == 160
    assert own["mapping"] is None  # the check predicts the model's own category names


def test_the_spec_of_an_own_model_that_is_ready_carries_its_mapping(setup):
    _, state, runner = setup
    number = add_own_model(state, {"a": "a"})
    check_done(state, number)
    spec = runner.prediction_spec(runner.predictor(1, number), [], {"confidence": 0.3}, ["a"], "cpu")
    assert spec["own"]["mapping"] == {"a": "a"} and spec["classes"] == ["a"] and spec["keep"] == ["a"]


def test_the_image_size_of_an_own_checkpoint_defaults_to_the_architectures(setup):
    _, state, runner = setup
    number = add_own_model(state, input={})
    predictor = runner.predictor(1, number, checking=True)
    own = runner.prediction_spec(predictor, [], {"confidence": 0.3}, None, "cpu")["own"]
    assert own["build"]["params"]["image_size"] == get_model("resnet18").image_size


def test_the_spec_of_other_own_formats_has_no_architecture(setup):
    _, state, runner = setup
    card = new_card({"format": "hf", "hub": "org/vit"}, {})
    card.update(task_kind="classification", categories=["a", "b"])
    number = ModelStore(state.store.dir(1)).add_own(card, None)["number"]
    own = runner.prediction_spec(
        runner.predictor(1, number, checking=True), [], {"confidence": 0.3}, None, "cpu"
    )["own"]
    assert own["hub"] == "org/vit" and own["path"] is None and "worker" not in own and "build" not in own
    assert own["input"]["resize"] == "stretch" and own["input"]["mean"] == [0.485, 0.456, 0.406]


def test_a_run_with_tiles_trains_on_tiles_and_its_model_keeps_them(setup):
    client, state, runner = setup
    version = detection_version(client, state)
    store = RunStore(state.store.dir(1))
    config = RunConfig(
        dataset=version,
        model="fasterrcnn_mobilenet_v3_large_fpn",
        params={"tile_size": 32},
        metric="map50_95",
    )
    n = store.create(config)["number"]
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    tiles = run["tiling"]
    assert (tiles["size"], tiles["overlap"], tiles["min_visible"]) == (32, 0.2, 0.25)
    # a 64 x 48 photo makes 3 x 2 tiles: the training keeps the one with the box and one empty tile
    assert tiles["tiles"]["train"] == 2 * tiles["photos"]["train"]
    assert tiles["tiles"]["val"] == 6 * tiles["photos"]["val"]
    assert client.post("/api/projects/1/models", json={"run": n}).status_code == 200
    card = ModelStore(state.store.dir(1)).list()[-1]
    assert card["tiling"] == tiles
    (listed,) = [
        m
        for m in client.get("/api/projects/1/preannotations").json()["models"]
        if m["number"] == card["number"]
    ]
    size = next(o for o in listed["options"] if o["name"] == "tile_size")
    assert size["default"] == 32 and size["trained"] is True


def test_the_children_of_a_grid_over_tile_sizes_record_their_tiles(setup):
    client, state, runner = setup
    version = detection_version(client, state)
    store = RunStore(state.store.dir(1))
    config = RunConfig(
        dataset=version,
        model="fasterrcnn_mobilenet_v3_large_fpn",
        mode="grid",
        grid={"tile_size": [0, 32]},
        metric="accuracy",  # what the fake worker reports, to rank the children
    )
    n = store.create(config)["number"]
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    first, second = run["children"]
    assert "tiling" not in first and second["tiling"]["size"] == 32


def test_an_open_vocabulary_model_looks_for_the_classes_kept_by_name(setup):
    """#625: the spec's queries are the project's classes to keep; transformers is installed for it."""
    _, state, runner = setup
    state.store.update(1, task="detection", classes=["cat", "traffic light", "dog"])
    number = ModelStore(state.store.dir(1)).add_public("owlvit_base_patch32", {}, ["cat"])["number"]
    predictor = runner.predictor(1, number)
    assert predictor.public.open_vocabulary and predictor.packages == ("torch", "torchvision", "transformers")
    spec = runner.prediction_spec(predictor, [], {"confidence": 0.1}, ["dog", "cat"], "cpu")
    assert spec["public"]["queries"] == ["cat", "dog"] and spec["public"]["builder"].startswith("owlvit:")
    every = runner.prediction_spec(predictor, [], {"confidence": 0.1}, None, "cpu")["public"]["queries"]
    assert every == ["cat", "traffic light", "dog"]  # the project's current classes, as typed
    prompts = {"traffic light": ["a traffic light on a pole", "traffic signal"], "dog": ["dog"]}
    written = runner.prediction_spec(
        predictor, [], {"confidence": 0.1}, ["traffic light", "cat"], "cpu", prompts
    )
    assert written["public"]["queries"] == ["cat", "a traffic light on a pole", "traffic signal"]
    assert written["public"]["query_classes"] == ["cat", "traffic light", "traffic light"]
    state.store.update(1, classes=[])
    with pytest.raises(RunnerError, match="no class for this open-vocabulary model"):
        runner.predictor(1, number)


def test_a_grid_reports_its_epochs_over_every_child_to_the_queue(setup, monkeypatch):
    """The job's done/total are epochs of the whole run, never the steps of one epoch of one child."""
    _, state, runner = setup
    seen = record_progress(monkeypatch)
    store = RunStore(state.store.dir(1))
    # the fake trains 2 epochs: the child given 3 ends early and its third epoch leaves the total
    n = composite(state, mode="grid", grid={"epochs": [3, 2]})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == [(0, 5), (1, 5), (2, 5), (3, 4), (4, 4)]


def test_a_single_run_reports_its_epochs_to_the_queue(setup, monkeypatch):
    _, state, runner = setup
    seen = record_progress(monkeypatch)
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    assert wait_for(finished(RunStore(state.store.dir(1)), n))["status"] == "done"
    assert seen == [(0, 2), (1, 2), (2, 2)]


@pytest.mark.parametrize(
    ("code", "statuses"),
    [
        ("weights_download_failed", ["failed", "skipped", "skipped"]),  # systematic: stops at the first
        ("boom_code", ["failed", "failed", "skipped"]),  # the first two fail the same way
        ("out_of_memory", ["failed", "failed", "failed"]),  # another child may fit: never stops
    ],
)
def test_a_failure_that_would_repeat_in_every_child_stops_the_grid(setup, code, statuses):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"fake": "fail", "code": code}, grid={"epochs": [1, 2, 3]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and run["error_code"] == code
    assert [c["status"] for c in run["children"]] == statuses
    stopped = "skipped" in statuses
    assert ("The grid stopped at" in run["error"]) is stopped
    assert run.get("stopped_at") == (f"c{statuses.index('skipped')}" if stopped else None)
    assert ("trainings not started" in (store.path(n) / "log.txt").read_text()) is stopped


def test_a_grid_keeps_only_the_weights_of_its_best_child_so_far(setup, monkeypatch):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2}, grid={"score": [0.3, 0.9, 0.5]})
    seen = []
    real_train = runner._train

    def train(*args, **kwargs):
        seen.append(child_weights(store, n))
        real_train(*args, **kwargs)

    monkeypatch.setattr(runner, "_train", train)
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == [[], ["c1/best.pt", "c1/last.pt"], ["c2/best.pt", "c2/last.pt"]]
    assert child_weights(store, n) == [] and (store.path(n) / "best.pt").exists()


def test_the_folds_of_a_combination_keep_their_weights_until_it_closes(setup, monkeypatch):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, dataset=2, fold="all", mode="grid", grid={"score": [0.4, 0.8]})
    seen = []
    real_train = runner._train

    def train(*args, **kwargs):
        seen.append(child_weights(store, n))
        real_train(*args, **kwargs)

    monkeypatch.setattr(runner, "_train", train)
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    # c2 closes combination 1: only its best fold (c2, score 0.41) keeps weights; c3 is in combination 2
    assert seen[2] == ["c2/best.pt", "c2/last.pt"]
    assert seen[3] == ["c2/best.pt", "c2/last.pt", "c3/best.pt", "c3/last.pt"]


def test_a_cancelled_grid_ranks_the_children_that_finished_and_keeps_the_best_weights(setup, monkeypatch):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", params={"epochs": 2}, grid={"score": [0.3, 0.9, 0.5]})
    real_train = runner._train
    calls = []

    def train_then_cancel(*args, **kwargs):
        calls.append(1)
        real_train(*args, **kwargs)
        if len(calls) == 2:  # c1 and c2 finished: cancel before c3
            client.post(f"/api/projects/1/runs/{n}/cancel")

    monkeypatch.setattr(runner, "_train", train_then_cancel)
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "cancelled"
    assert [c["status"] for c in run["children"]] == ["done", "done", "cancelled"]
    results = store.results(n)
    assert results["partial"] is True and results["best_child"] == "c2" and results["best_combo"] == 2
    assert [(r["combo"], r["closed"]) for r in results["ranking"]] == [(2, True), (1, True), (3, False)]
    assert run["best_child"] == "c2" and run["best"]["value"] == 0.9
    assert child_weights(store, n) == [] and (store.path(n) / "best.pt").exists()


def test_a_grid_cancelled_in_its_first_child_has_no_best_and_no_weights(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="grid", grid={"fake": ["sleep"], "epochs": [1, 2]})
    runner.enqueue(1, n)
    wait_for(lambda: (store.path(n) / "c1" / "metrics.jsonl").exists() and store.metrics(n, "c1"))
    client.post(f"/api/projects/1/runs/{n}/cancel")
    run = wait_for(finished(store, n))
    assert run["status"] == "cancelled" and run.get("best_child") is None
    results = store.results(n)
    assert results["partial"] is True and results["best_child"] is None
    assert child_weights(store, n) == [] and not (store.path(n) / "best.pt").exists()


def test_a_grid_over_models_trains_each_child_with_its_model(setup):
    client, state, runner = setup
    store = RunStore(state.store.dir(1))
    grid = {"score": [0.3, 0.9]}
    n = composite(state, models=["resnet18", "resnet34"], mode="grid", params={"epochs": 2}, grid=grid)
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [(c["model"], c["values"]) for c in run["children"]] == [
        ("resnet18", {"model": "resnet18", "score": 0.3}),
        ("resnet34", {"model": "resnet34", "score": 0.3}),
        ("resnet18", {"model": "resnet18", "score": 0.9}),
        ("resnet34", {"model": "resnet34", "score": 0.9}),
    ]
    assert [c["combo"] for c in run["children"]] == [1, 2, 3, 4] and run["trainings"] == 4
    assert [store.child_config(n, f"c{k}").model for k in (1, 2)] == ["resnet18", "resnet34"]
    ranking = store.results(n)["ranking"]
    assert [(r["combo"], r["model"], r["params_m"]) for r in ranking[:2]] == [
        (3, "resnet18", 11.7),
        (4, "resnet34", 21.8),
    ]
    assert run["best_child"] == "c3" and len(runner.environment.ensured) == 1
    log = (store.path(n) / "log.txt").read_text()
    assert "== c2: model=resnet34, score=0.3 ==" in log
    detail = client.get(f"/api/projects/1/runs/{n}").json()
    assert detail["models"] == ["resnet18", "resnet34"] and detail["config"]["models"] == [
        "resnet18",
        "resnet34",
    ]
    assert client.get("/api/projects/1/runs").json()["runs"][0]["models"] == ["resnet18", "resnet34"]
    card = ModelStore(state.store.dir(1)).save_run(n)
    assert card["model"] == "resnet18" and card["child"] == "c3"


def test_a_grid_runs_each_model_with_its_own_worker_and_installs_every_package_once(setup):
    _, state, runner = setup
    script = runner._scripts("classification")
    kinds = []
    runner._scripts = lambda kind: kinds.append(kind) or script
    store = RunStore(state.store.dir(1))
    n = composite(state, models=["resnet18", "efficientnet_b0"], mode="grid", params={"epochs": 1})
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert sorted(set(kinds)) == sorted({worker_key(get_model(m)) for m in ("resnet18", "efficientnet_b0")})
    packages = runner.environment.ensured[0]
    assert len(packages) == len(set(packages))
    for model in ("resnet18", "efficientnet_b0"):
        assert set(get_model(model).packages) <= set(packages)


def test_a_grid_whose_model_left_the_catalogue_fails(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, models=["resnet18", "gone-model"], mode="grid", params={"epochs": 1})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed" and "gone-model" in run["error"]


def test_replicas_keep_the_best_seed_and_summarise_every_seed(setup):
    """#965: one combination of three seeds; its mean and 95 % interval are in the run's results."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = composite(state, mode="replicas", params={"epochs": 1, "score": 0.6}, grid={"seed": [4, 5, 6]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done", run
    assert [c["combo"] for c in run["children"]] == [1, 1, 1] and run["best_child"] in ("c1", "c2", "c3")
    results = store.results(n)
    assert results["replicas"]["seeds"] == [4, 5, 6] and len(results["ranking"]) == 1
    accuracy = results["replicas"]["val"]["accuracy"]
    assert (
        accuracy["n"] == 3 and accuracy["mean"] == pytest.approx(0.6) and accuracy["sd"] == pytest.approx(0.0)
    )
    assert (store.path(n) / "best.pt").exists() and not list(store.path(n).glob("c*/*.pt"))
