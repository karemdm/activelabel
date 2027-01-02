"""runner"""

import json
import sys
from functools import partial, partialmethod
from types import SimpleNamespace

import pytest
from runner_cases import (  # noqa: F401  (pytest fixtures)
    Flag,
    Hold,
    LicensedEnv,
    _broken_store,
    _deleted_run,
    add_own_model,
    check_done,
    composite,
    crashed_run,
    detection_version,
    fresh,
    new_run,
    new_run_on,
    record_progress,
    resumable,
    save_model,
    store_status,
    times_of,
)
from training_fakes import finished, tmp_dirs, wait_for

from activelabel.core.constants import CANCELLED
from activelabel.core.storage import now
from activelabel.datasets.store import DatasetStore
from activelabel.preannotate.run import PreannotationStore
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.licences import LicenceStore
from activelabel.training.environment.processes import RunConflict, RunnerError
from activelabel.training.models.own_models import new_card
from activelabel.training.models.store import ModelStore
from activelabel.training.runs import runner as queue_runner
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.listing import duration_ms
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


def _slow_install(original, installed, packages, check, step):
    """``ensure`` that takes a while and notes when it ended."""
    have = original(packages, check, step)
    before = now()
    wait_for(lambda: now() > before, timeout=5)  # the install ends in a later second than it began
    installed.append(now())
    return have


def test_the_start_of_a_run_is_after_the_environment_was_prepared(setup):
    """#1097: the first training of a workspace installs the environment; its duration must not count it."""
    _, state, runner = setup
    installed: list = []
    runner.environment.ensure = partial(_slow_install, runner.environment.ensure, installed)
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
    # never resumed: only best.pt stays (#1775)
    wait_for(lambda: not (store.path(n) / "last.pt").exists())
    assert (store.path(n) / "best.pt").exists()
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


def test_a_native_crash_is_a_readable_failure_with_its_code(setup):
    """A worker killed by the system shows ``process_crashed``, not a bare 3221225477."""
    _, state, runner = setup
    n = new_run(state, fake="crash")
    runner.enqueue(1, n)
    run = wait_for(finished(RunStore(state.store.dir(1)), n))
    assert run["status"] == "failed" and run["error_code"] == "process_crashed"
    assert run["error_params"]["code"] in ("0xC0000005", "SIGSEGV") and "crashed" in run["error"]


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
    )  # past the license: this classification version has no boxes
    assert runner.environment.ensured[0][0] == "ultralytics"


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
    again = client.post(f"/api/projects/1/runs/{n}/cancel")  # already canceled: nothing to do (#1772)
    assert again.status_code == 409 and again.json()["code"] == "run_not_active"


def test_one_at_a_time_and_queue_position(setup, tmp_path):
    _, state, runner = setup
    gate = tmp_path / "gate"
    first, second, third = (new_run(state, gate=str(gate)) for _ in range(3))
    for n in (first, second, third):
        runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.get(first)["status"] == "running" and store.metrics(first))
    assert store.get(second)["status"] == "queued" and runner.queue_positions(1) == {second: 1, third: 2}
    runner.cancel(1, third)  # a queued run is canceled without starting
    assert store.get(third)["status"] == "cancelled"
    gate.write_text("go")
    wait_for(lambda: store.get(second)["status"] == "done")
    assert store.get(first)["status"] == "done" and runner.queue_positions(1) == {}
    assert store.get(second)["queue_position"] is None  # never written while it waited
    t1 = json.loads((store.path(first) / "times.json").read_text())
    t2 = json.loads((store.path(second) / "times.json").read_text())
    assert t1[1] <= t2[1] and not (store.path(third) / "env.json").exists()
    assert store.get(second)["started"] >= store.get(first)["finished"]


def test_jobs_carry_the_number_and_data_version_of_their_run(setup):
    """#1958: the queue tells a hundred waiting runs apart by their number and the version they train on."""
    client, state, runner = setup
    n = new_run(state)
    runner.enqueue(1, n)
    wait_for(lambda: store_status(state, n) == "done")
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training"]
    assert job.as_dict()["params"] == {"number": n, "version": RunStore(state.store.dir(1)).config(n).dataset}
    assert runner._jobs.submit(1, "analyze", lambda progress: {}).as_dict()["params"] == {}
    store = RunStore(state.store.dir(1))
    again = new_run(state)
    store.update(
        again, resumes=[{"from_epoch": 1, "auto": True}]
    )  # resumed by itself after a restart (#3436)
    runner.enqueue(1, again)
    wait_for(lambda: store_status(state, again) == "done")
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training" and j.params["number"] == again]
    assert job.params["resumed"] == "restart"


def test_run_store_keeps_the_device_choice(setup):
    _, state, _ = setup
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=1, model="resnet18")
    assert store.create(config)["device_choice"] == "auto"
    assert store.create(config, "cpu")["device_choice"] == "cpu"
    assert store.get(2)["device_choice"] == "cpu"


def test_a_failed_run_resumes_from_its_checkpoint(resumable):
    client, state, runner = resumable
    store, n = crashed_run(state, runner)
    with (store.path(n) / "metrics.jsonl").open("a", encoding="utf-8") as f:
        f.write(json.dumps({"epoch": 3, "val_accuracy": 9.0}) + "\n")  # written after the checkpoint
    trained = duration_ms(store.get(n))
    answer = client.post(f"/api/projects/1/runs/{n}/resume")
    assert answer.status_code == 200, answer.text
    assert answer.json()["resumes"][0]["from_epoch"] == 2 and answer.json()["error"] == ""
    assert answer.json()["trained_before_ms"] == trained  # the resumed run keeps what it trained (#3643)
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and run["resume"] is False and run["checkpoint_epoch"] == 3
    assert duration_ms(run) >= trained
    assert [m["epoch"] for m in store.metrics(n)] == [1, 2, 3] and store.metrics(n)[-1]["val_accuracy"] < 1
    assert "checkpoint" not in store.metrics(n)[0]
    assert "resumed after epoch 2" in (store.path(n) / "log.txt").read_text()
    again = client.post(f"/api/projects/1/runs/{n}/resume")
    assert again.status_code == 409 and again.json()["code"] == "run_not_resumable"


def record_epochs(self, seen, run, original, number, **fields):
    """``RunStore.update`` that also keeps each ``epoch`` written to run ``run`` in ``seen``.

    Args:
        self: The store.
        seen: Where the epochs go.
        run: The run watched.
        original: The real ``RunStore.update``.
        number: The run updated.
        **fields: The fields written.

    Returns:
        What the real update returns.
    """
    if number == run and "epoch" in fields:
        seen.append(fields["epoch"])
    return original(self, number, **fields)


def test_a_resumed_run_never_reads_as_epoch_0(resumable, monkeypatch):
    """#4617: a run that goes on keeps the epochs it had done while it prepares, never ``epoch: 0``."""
    client, state, runner = resumable
    store, n = crashed_run(state, runner)
    seen: list[int] = []
    monkeypatch.setattr(RunStore, "update", partialmethod(record_epochs, seen, n, RunStore.update))
    assert client.post(f"/api/projects/1/runs/{n}/resume").status_code == 200
    wait_for(finished(store, n))
    assert seen and seen[0] == 2 and 0 not in seen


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
    assert store.get(second)["status"] == "queued"  # the gate holds the first: the lane is taken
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
    assert runner.queue_positions(1) == {g2: 1, c2: 1, g3: 2}
    runner.cancel(1, g2)  # the one behind it moves up
    assert runner.queue_positions(1) == {c2: 1, g3: 1} and runner.queue_positions(2) == {}
    gate.write_text("go")
    for n in (g1, c1, c2, g3):
        wait_for(finished(store, n))
    assert runner.queue_positions(1) == {} and store.get(g3)["queue_position"] is None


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


def test_shutdown_during_a_training_leaves_it_running_for_the_next_start(setup, fresh):
    """#3829: a stop of the app leaves the run as a crash does; the next start records it interrupted."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state, fake="sleep")
    runner.enqueue(1, n)
    wait_for(lambda: store.metrics(n))
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training"]
    runner.shutdown()
    wait_for(lambda: job.status == CANCELLED and tmp_dirs(runner) == [])
    assert store.get(n)["status"] == "running"
    fresh().recover()
    run = store.get(n)
    assert run["status"] == "failed" and run["error_code"] == "server_restarted"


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


def test_cancel_job_of_a_queued_export_marks_its_model_card_cancelled(setup):
    """#1914: the global cancel of an export does what the model page's cancel does."""
    _, state, runner = setup
    hold = Hold()
    runner._jobs.submit(1, "hold", hold, device="cpu")
    assert hold.started.wait(2)
    store = ModelStore(state.store.dir(1))
    number = store.add_own(new_card({"format": "checkpoint", "file": "w.pt", "model": "resnet18"}, {}), None)[
        "number"
    ]
    store.set_export(number, "onnx", status="queued")
    runner._submit_export(1, number, "onnx")
    (export_job,) = [j for j in runner._jobs.list(1) if j.kind == "export"]
    assert runner.cancel_job(export_job.id) is True
    assert export_job.status == CANCELLED
    assert store.get(number)["exports"]["onnx"]["status"] == "cancelled"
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
        assert (store.path(n) / "best.pt").exists()
        # a finished run keeps no checkpoint (#1775)
        wait_for(lambda: not (store.path(n) / "last.pt").exists())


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


def test_a_single_run_reports_its_epochs_to_the_queue(setup, monkeypatch):
    _, state, runner = setup
    seen = record_progress(monkeypatch)
    n = new_run(state, epochs=2)
    runner.enqueue(1, n)
    assert wait_for(finished(RunStore(state.store.dir(1)), n))["status"] == "done"
    assert seen == [(0, 2), (1, 2), (2, 2)]


def test_has_active_covers_training_until_it_ends(setup, tmp_path):
    _, state, runner = setup
    gate = tmp_path / "gate"
    assert runner.has_active(1) is False
    n = new_run(state, gate=str(gate))
    runner.enqueue(1, n)
    store = RunStore(state.store.dir(1))
    assert runner.has_active(1) is True and runner.has_active(2) is False
    wait_for(lambda: store.get(n)["status"] == "running")
    assert runner.has_active(1) is True
    gate.write_text("go")
    wait_for(lambda: store.get(n)["status"] == "done")
    wait_for(lambda: runner.has_active(1) is False)
    assert runner._job_ids == {}


def test_has_active_covers_export(setup, tmp_path):
    client, state, runner = setup
    (tmp_path / "export_onnx.py").write_text("import json, sys, time\ntime.sleep(60)\n")
    save_model(client, state, runner)
    runner.enqueue_export(1, 1, "onnx")
    assert runner.has_active(1) is True
    wait_for(lambda: ModelStore(state.store.dir(1)).get(1)["exports"]["onnx"]["status"] == "running")
    assert runner.has_active(1) is True


def test_busy_blocks_project_and_image_deletion(setup, tmp_path):
    client, state, runner = setup
    gate = tmp_path / "gate"
    n = new_run(state, gate=str(gate))
    runner.enqueue(1, n)
    wait_for(lambda: RunStore(state.store.dir(1)).get(n)["status"] == "running")
    ids = [r.id for r in state.manifest(1).all()]
    assert (
        client.post("/api/projects/1/images/delete", json={"ids": ids[:1], "confirm": True}).status_code
        == 409
    )
    resp = client.request("DELETE", "/api/projects/1", json={"confirm_name": "P"})
    assert resp.status_code == 409 and "training" in resp.json()["detail"]
    assert state.project(1).name == "P"
    gate.write_text("go")
    wait_for(lambda: RunStore(state.store.dir(1)).get(n)["status"] == "done")
    wait_for(lambda: not runner.has_active(1))
    assert client.request("DELETE", "/api/projects/1", json={"confirm_name": "P"}).status_code == 200


def test_run_fails_readably_when_version_is_deleted(setup):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    DatasetStore(state.store.dir(1)).delete(1)
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "failed"
    assert run["error"] == "The data split version of this run was deleted."
    wait_for(lambda: tmp_dirs(runner) == [])  # removed right after the status is written


def test_cancelled_waiting_run_leaves_no_job_entry(setup, tmp_path):
    _, state, runner = setup
    gate = tmp_path / "gate"
    first, second = new_run(state, gate=str(gate)), new_run(state)
    runner.enqueue(1, first)
    runner.enqueue(1, second)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.get(first)["status"] == "running")
    runner.cancel(1, second)
    gate.write_text("go")
    wait_for(lambda: store.get(first)["status"] == "done")
    wait_for(lambda: not runner.has_active(1))
    assert runner._job_ids == {} and runner._pre_jobs == {}


def test_delete_queued_run_leaves_the_queue(setup, tmp_path):
    client, state, runner = setup
    gate = tmp_path / "gate"
    first, second = new_run(state, gate=str(gate)), new_run(state)
    runner.enqueue(1, first)
    runner.enqueue(1, second)
    store = RunStore(state.store.dir(1))
    wait_for(lambda: store.get(first)["status"] == "running")
    resp = client.request("DELETE", f"/api/projects/1/runs/{second}", json={"confirm": True})
    assert resp.status_code == 200
    assert (second not in [r["number"] for r in store.list()]) and (1, second) not in runner._waiting
    gate.write_text("go")
    wait_for(lambda: store.get(first)["status"] == "done")
    wait_for(lambda: not runner.has_active(1))
    assert runner._job_ids == {}


def test_a_paused_run_resumes_after_its_last_epoch(resumable):
    """#3435: Pause stops the process now; Resume goes on in the same run after the last finished epoch."""
    client, state, runner = resumable
    store = RunStore(state.store.dir(1))
    n = new_run(state, hold=True)
    queued = new_run(state)
    runner.enqueue(1, n)
    runner.enqueue(1, queued)
    wait_for(lambda: store.get(n)["status"] == "running" and store.metrics(n))
    refused = client.post(f"/api/projects/1/runs/{queued}/pause")
    assert refused.status_code == 409 and refused.json()["code"] == "run_not_pausable"
    answer = client.post(f"/api/projects/1/runs/{n}/pause")
    assert answer.status_code == 200, answer.text
    run = wait_for(finished(store, n))
    assert run["status"] == CANCELLED and run["paused"] is True and run["checkpoint_epoch"] == 1
    (job,) = [j for j in runner._jobs.list(1) if j.kind == "training" and j.params["number"] == n]
    assert job.params["paused"] is True
    wait_for(lambda: store.get(queued)["status"] == "done")
    resumed = client.post(f"/api/projects/1/runs/{n}/resume")
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["paused"] is False and resumed.json()["resumes"][0]["from_epoch"] == 1
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and [m["epoch"] for m in store.metrics(n)] == [1, 2, 3]
    assert client.post("/api/projects/1/runs/99/pause").status_code == 404


def test_a_run_paused_before_its_first_checkpoint_starts_again(setup, tmp_path):
    """#3435: without a checkpoint, Resume of a paused run trains from the beginning in the same run."""
    client, state, runner = setup
    gate = tmp_path / "gate"
    store = RunStore(state.store.dir(1))
    n = new_run(state, gate=str(gate))
    runner.enqueue(1, n)
    wait_for(lambda: store.get(n)["status"] == "running" and store.metrics(n))
    runner.pause(1, n)
    assert wait_for(finished(store, n))["paused"] is True
    gate.write_text("go")
    resumed = client.post(f"/api/projects/1/runs/{n}/resume")
    assert resumed.status_code == 200, resumed.text
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and run["resume"] is False and run["paused"] is False


def test_a_grid_run_cannot_be_paused(setup):
    _, state, runner = setup
    folds = composite(state, fold="all")
    RunStore(state.store.dir(1)).update(folds, status="running")
    with pytest.raises(RunConflict) as caught:
        runner.pause(1, folds)
    assert caught.value.code == "run_not_pausable"


def test_the_end_of_a_job_never_forgets_the_job_a_resume_queued_meanwhile(setup):
    """#4525: the old job's cleanup runs after its status was written; a resume in between keeps its job."""
    _, _, runner = setup
    runner._job_ids[(1, 5)] = "new"
    runner._forget_job((1, 5), "old")
    assert runner._job_ids[(1, 5)] == "new"
    runner._forget_job((1, 5), "new")
    assert (1, 5) not in runner._job_ids


def test_a_run_stopped_while_installing_its_environment_did_not_train(setup):
    """#4525: the install before the training is not in its duration, even when it fails."""
    _, state, runner = setup
    store = RunStore(state.store.dir(1))
    n = new_run(state)
    store.update(n, status="running", started=now(), phase="environment")
    assert set(runner._end_times(store, n)) == {"finished", "started"}
    assert runner._end_times(store, n)["started"] is None
    store.update(n, phase="training")
    assert set(runner._end_times(store, n)) == {"finished"}
