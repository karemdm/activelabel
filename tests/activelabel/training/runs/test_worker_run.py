"""What a worker's failure and warnings become in the status of a run."""

import json
import os
import sys
import threading
import time

import pytest

from activelabel.jobs.jobs import Cancelled, Job, Progress
from activelabel.training.environment import processes
from activelabel.training.environment.licences import LICENCES, LicenceNotAccepted
from activelabel.training.environment.processes import RunnerError
from activelabel.training.environment.setup import TrainingEnvError
from activelabel.training.runs import ranking as runs_ranking
from activelabel.training.runs import runner as queue_runner
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.store import RunStore
from activelabel.training.runs.worker_run import (
    applied_params,
    epoch_text,
    failure_fields,
    fields_text,
    warning_entry,
)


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


def test_the_applied_params_are_the_defaults_of_the_day_with_what_was_set():
    """``config.yaml`` keeps what was set; ``run.json`` applied_params has every value the training got."""
    config = RunConfig(dataset=1, model="resnet18", params={"epochs": 3, "lr": 0.02})
    applied = applied_params({"params": config.effective_params()})
    assert applied["epochs"] == 3 and applied["lr"] == 0.02
    assert applied["optimizer"] and applied["scheduler"] and applied["image_size"]  # defaults
    assert "start" not in applied
    assert applied_params({"params": {"a": 1, "b": None, "start": "scratch"}}) == {"a": 1}


def test_setup_events_add_up_in_the_status_and_the_log_says_each_value_once(tmp_path):
    store = RunStore(tmp_path / "runs")
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    runner = queue_runner.TrainingRunner(tmp_path / "ws", lambda _project: tmp_path)
    log_path = tmp_path / "log.txt"
    target = runs_ranking.Target(
        store.path(n), log_path, lambda **f: store.update(n, **f), runs_ranking.EpochClock(1)
    )
    state = {"results": None, "error": "", "last": 0.0, "warnings": []}
    with log_path.open("w", encoding="utf-8") as log:
        runner._handle(
            json.dumps({"event": "setup", "reproducibility": {"seed": 42}}),
            log,
            target,
            None,
            "val_accuracy",
            state,
        )
        runner._handle(
            json.dumps({"event": "setup", "device": "cpu"}), log, target, None, "val_accuracy", state
        )
    assert store.get(n)["setup"] == {"reproducibility": {"seed": 42}, "device": "cpu"}
    text = log_path.read_text(encoding="utf-8")
    assert text.count("reproducibility") == 1 and text.count("setup: ") == 2


class _Progress:
    """Stands for the progress handle of the job: the clock reports to it."""

    def update(self, **_fields):
        return None

    def tag(self, **_params):
        return None


def test_an_epoch_that_names_its_selection_keeps_that_value_as_the_best(tmp_path):
    """#2598: a regression of two targets is shown by its normalized error, not the mean of mixed units."""
    store = RunStore(tmp_path / "runs")
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    runner = queue_runner.TrainingRunner(tmp_path / "ws", lambda _project: tmp_path)
    log_path = tmp_path / "log.txt"
    target = runs_ranking.Target(
        store.path(n), log_path, lambda **f: store.update(n, **f), runs_ranking.EpochClock(1)
    )
    state = {"results": None, "error": "", "last": 0.0, "warnings": []}
    event = {"event": "epoch", "epoch": 1, "best": True, "val_rmse": 10.8, "val_rmse_norm": 0.7}
    with log_path.open("w", encoding="utf-8") as log:
        runner._handle(
            json.dumps({**event, "selection": "rmse_norm"}), log, target, _Progress(), "val_rmse", state
        )
    run = store.get(n)
    assert run["best"] == {"epoch": 1, "value": 0.7} and run["selection"] == "rmse_norm"
    rows = (store.path(n) / "metrics.jsonl").read_text(encoding="utf-8")
    assert "selection" not in rows and "val_rmse_norm" in rows


def test_a_resume_from_an_epoch_before_the_recorded_one_drops_it_and_its_checkpoint(tmp_path):
    """#4522: a worker killed after the server recorded epoch 2, before its last.pt moved, goes on from 1."""
    store = RunStore(tmp_path / "runs")
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    runner = queue_runner.TrainingRunner(tmp_path / "ws", lambda _project: tmp_path)
    log_path = tmp_path / "log.txt"
    target = runs_ranking.Target(
        store.path(n), log_path, lambda **f: store.update(n, **f), runs_ranking.EpochClock(3)
    )
    state = {"results": None, "error": "", "last": 0.0, "warnings": []}
    lines = [
        {"event": "epoch", "epoch": 1, "checkpoint": True, "val_accuracy": 0.5},
        {"event": "epoch", "epoch": 2, "checkpoint": True, "val_accuracy": 0.6},
        {"event": "resumed", "epoch": 1},
    ]
    with log_path.open("w", encoding="utf-8") as log:
        for line in lines:
            runner._handle(json.dumps(line), log, target, _Progress(), "val_accuracy", state)
            if line["event"] == "epoch":
                assert store.get(n)["checkpoint_epoch"] == line["epoch"]
    assert store.get(n)["checkpoint_epoch"] == 1
    assert [m["epoch"] for m in store.metrics(n)] == [1]


def test_the_log_writes_setup_and_epoch_events_as_readable_lines():
    """#2678: the log has no raw JSON; numbers keep 4 significant digits."""
    assert fields_text({"device": "cpu", "amp": False, "repro": {"seed": 42, "cuda": None}}) == (
        "device=cpu, amp=false, repro=(seed=42, cuda=none)"
    )
    row = {"epoch": 2, "epochs": 5, "train_loss": 0.958472, "lr": 0.00025, "best": True}
    assert epoch_text(row) == "Epoch 2/5: train_loss=0.9585, lr=0.00025 (best)"
    assert epoch_text({**row, "best": False}).endswith("lr=0.00025")


def _gpus_seen_by_a_training(tmp_path, device):
    """What ``CUDA_VISIBLE_DEVICES`` a worker started for a training on ``device`` finds."""
    store = RunStore(tmp_path / device.replace(":", "_"))
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    runner = queue_runner.TrainingRunner(tmp_path / "ws", lambda _project: tmp_path)
    target = runs_ranking.Target(
        store.path(n), tmp_path / "log.txt", lambda **f: store.update(n, **f), runs_ranking.EpochClock(1)
    )
    script = (
        "import json, os; print(json.dumps({'event': 'done', 'results': "
        "{'gpus': os.environ.get('CUDA_VISIBLE_DEVICES', 'unset')}}))"
    )
    spec = {"metric": "accuracy", "params": {}, "device": device}
    progress = Progress(Job("j", 1, "training"), threading.Event())
    runner._train((1, n), target, progress, [sys.executable, "-c", script], tmp_path, spec)
    return json.loads((store.path(n) / "results.json").read_text(encoding="utf-8"))["gpus"]


def test_a_training_on_the_cpu_does_not_see_the_gpus(tmp_path):
    """#3487: PyTorch's optimizers open the GPU at every step; a CPU training took GPU memory and failed with
    "CUDA error: out of memory" while a training on the GPU had it all. An empty value still shows the GPUs
    on Windows; ``-1`` hides them."""
    assert _gpus_seen_by_a_training(tmp_path, "cpu") == "-1"
    assert _gpus_seen_by_a_training(tmp_path, "cuda:0") == os.environ.get("CUDA_VISIBLE_DEVICES", "unset")


def _train_a_worker_that_stops(tmp_path, runner):
    """Run, through ``_train``, a worker that ends by itself with code 3 and no error event."""
    store = RunStore(tmp_path / "runs")
    n = store.create(RunConfig(dataset=1, model="resnet18"))["number"]
    target = runs_ranking.Target(
        store.path(n), tmp_path / "log.txt", lambda **f: store.update(n, **f), runs_ranking.EpochClock(1)
    )
    progress = Progress(Job("j", 1, "training"), threading.Event())
    cmd = [sys.executable, "-c", "raise SystemExit(3)"]
    runner._train((1, n), target, progress, cmd, tmp_path, {"metric": "accuracy", "params": {}})


def test_a_worker_that_stops_by_itself_fails_its_run_only_after_a_grace(tmp_path, monkeypatch):
    """#3810: when the whole tree of the server is stopped the worker can die first; its run must still be
    running when the server dies, so the next start resumes it instead of keeping ``process_stopped``."""
    monkeypatch.setattr(processes, "STOP_GRACE", 1.0)
    runner = queue_runner.TrainingRunner(tmp_path / "ws", lambda _project: tmp_path)
    start = time.monotonic()
    with pytest.raises(RunnerError) as stopped:
        _train_a_worker_that_stops(tmp_path, runner)
    assert time.monotonic() - start >= 1.0
    assert (stopped.value.code, stopped.value.params) == ("process_stopped", {"code": 3})


def test_a_stop_of_the_app_during_the_grace_makes_the_run_interrupted(tmp_path, monkeypatch):
    """#3810: the app stopping while a stopped worker waits its grace ends the run as interrupted."""
    monkeypatch.setattr(processes, "STOP_GRACE", 5.0)
    runner = queue_runner.TrainingRunner(tmp_path / "ws", lambda _project: tmp_path)
    threading.Timer(0.5, setattr, (runner, "_closing", True)).start()
    with pytest.raises(Cancelled):
        _train_a_worker_that_stops(tmp_path, runner)
