import json
import threading
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import pytest
from raisers import Raises
from training_fakes import saved_model_project, wait_for

from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.jobs.jobs import Cancelled
from activelabel.jobs.scheduler import CPU
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.processes import RunnerError
from activelabel.training.inference import export as export_module
from activelabel.training.inference.export import EXPORT_PACKAGES, EXPORT_SCRIPT, ModelExports, check_image
from activelabel.training.models import store as store_module
from activelabel.training.models.own_models import new_card
from activelabel.training.models.store import ModelError, ModelNotFound, ModelStore
from activelabel.training.runs.config import RunConfig
from activelabel.training.runs.runner import TrainingRunner


def own_model(project):
    store = ModelStore(project)
    store.add_own(
        new_card({"format": "checkpoint", "file": "w.pt", "model": "resnet18"}, {"label": "Mine"}), None
    )
    return store


def test_the_export_script_and_packages_of_each_format():
    assert EXPORT_SCRIPT.name == "export_onnx.py" and EXPORT_SCRIPT.exists()
    assert EXPORT_PACKAGES == {"onnx": ("onnx", "onnxruntime"), "torchscript": ()}
    assert issubclass(TrainingRunner, ModelExports)


def test_an_unknown_format_is_refused_before_the_model_is_read(tmp_path):
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    with pytest.raises(ModelError) as refused:
        runner.enqueue_export(1, 1, "zip")
    assert refused.value.code == "format_invalid"
    with pytest.raises(ModelNotFound):
        runner.enqueue_export(1, 1, "onnx")


def test_a_model_without_that_format_is_refused(tmp_path):
    own_model(tmp_path / "project")
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    with pytest.raises(ModelError) as refused:
        runner.enqueue_export(1, 1, "onnx")
    assert refused.value.code == "export_not_available"


def test_a_failed_export_drops_its_partial_file_and_records_the_error(tmp_path):
    store = own_model(tmp_path / "project")
    part = (store.path(1) / "model.onnx").with_suffix(".part")
    part.write_bytes(b"half")
    ModelExports._export_failed(store, 1, "onnx", "broken")
    assert not part.exists()
    assert store.get(1)["exports"]["onnx"]["status"] == "failed"
    assert store.get(1)["exports"]["onnx"]["error"] == "broken"


def test_the_export_job_of_a_deleted_model_does_nothing(tmp_path):
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    runner._export(1, 1, "onnx", None)  # the model was deleted while waiting: nothing to record
    assert not (tmp_path / "training" / "tmp").exists()


def test_an_onnx_file_is_checked_on_a_validation_image_of_the_model_version(tmp_path):
    client, state, runner = saved_model_project(tmp_path, images=6)
    try:
        project_dir = state.store.dir(1)
        config = RunConfig(dataset=1, model="resnet18")
        val = DatasetStore(project_dir).image_ids(1, "val")
        path = check_image(project_dir, config)
        assert path is not None and Path(path).exists()
        assert Path(path) == Manifest(project_dir).file_path(Manifest(project_dir).get(val[0])).resolve()
        assert check_image(project_dir, RunConfig(dataset=9, model="resnet18")) is None
        for record in Manifest(project_dir).active():
            Manifest(project_dir).file_path(record).unlink()
        assert check_image(project_dir, config) is None
    finally:
        runner.shutdown()


def test_the_check_image_is_a_validation_image_with_labels_first(tmp_path):
    """#3842: a detector checked on a background finds nothing, and two empty answers compare nothing."""
    client, state, runner = saved_model_project(tmp_path, images=6)
    try:
        project_dir = state.store.dir(1)
        store = DatasetStore(project_dir)
        val = store.image_ids(1, "val")
        assert len(val) >= 2
        version = json.loads(store._file(1).read_text(encoding="utf-8"))
        version["labels"][val[0]] = []  # the first validation image is a background
        store._file(1).write_text(json.dumps(version), encoding="utf-8")
        path = check_image(project_dir, RunConfig(dataset=1, model="resnet18"))
        manifest = Manifest(project_dir)
        assert Path(path) == manifest.file_path(manifest.get(val[1])).resolve()
    finally:
        runner.shutdown()


def record_export(seen, project_id, number, fmt, cmd, tmp, log, progress):
    """Stands in for the export process: keeps the spec's check image and writes the file."""
    spec = json.loads(Path(cmd[-1]).read_text(encoding="utf-8"))
    seen.append(spec["check_image"])
    Path(spec["output"]).write_bytes(b"file")
    return {}


def test_a_torchscript_file_is_checked_on_the_validation_image_too(tmp_path, monkeypatch):
    """#3842: TorchScript is checked on the same validation image as ONNX, not on a random picture."""
    client, state, runner = saved_model_project(tmp_path, images=6)
    seen = []
    try:
        monkeypatch.setattr(runner, "_run_export", partial(record_export, seen))
        runner._export(1, 1, "torchscript", SimpleNamespace(check=lambda: None))
        expected = check_image(state.store.dir(1), RunConfig(dataset=1, model="resnet18"))
        assert seen == [expected] and expected is not None
    finally:
        runner.shutdown()


def test_a_queued_export_can_be_cancelled_and_says_its_place_in_the_queue(tmp_path):
    """#1759: an export waiting behind another job leaves the queue when canceled and is marked so."""
    store = own_model(tmp_path / "project")
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    gate = threading.Event()
    try:
        ahead = runner._jobs.submit(1, "training", lambda progress: gate.wait(10), device=CPU)
        wait_for(lambda: ahead.status == "running")
        waiting = runner._jobs.submit(1, "export", lambda progress: None, device=CPU)
        store.set_export(1, "onnx", status="queued", job=waiting.id)
        assert runner.export_position(waiting.id) == 1
        assert runner.export_position("") is None
        card = runner.cancel_export(1, 1, "onnx")
        assert card["exports"]["onnx"]["status"] == "cancelled"
        assert waiting.status == "cancelled" and runner.export_position(waiting.id) is None
        again = runner.cancel_export(1, 1, "onnx")  # nothing left to cancel
        assert again["exports"]["onnx"]["status"] == "cancelled"
    finally:
        gate.set()
        runner.shutdown()


def test_a_running_export_is_marked_cancelling_until_it_stops_and_a_new_one_clears_it(tmp_path, monkeypatch):
    """#1759: a running export stops at its next check; meanwhile the card says it is being canceled."""
    store = own_model(tmp_path / "project")
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    gate = threading.Event()
    try:
        running = runner._jobs.submit(1, "export", lambda progress: gate.wait(10), device=CPU)
        wait_for(lambda: running.status == "running")
        store.set_export(1, "onnx", status="running", job=running.id)
        card = runner.cancel_export(1, 1, "onnx")
        assert card["exports"]["onnx"]["status"] == "running"
        assert card["exports"]["onnx"]["cancelling"] is True
    finally:
        gate.set()
        runner.shutdown()
    store.set_export(1, "onnx", status="cancelled")
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    try:
        monkeypatch.setattr(store_module, "export_formats", lambda card: ["onnx"])
        monkeypatch.setattr(runner, "_submit_export", lambda *args: None)  # only the card matters here
        assert runner.enqueue_export(1, 1, "onnx")["exports"]["onnx"]["cancelling"] is False
    finally:
        runner.shutdown()


def test_the_cancelling_mark_is_cleared_once_the_cancel_completes(tmp_path, monkeypatch):
    """A running export marked ``cancelling`` ends as canceled with the mark cleared."""
    store = own_model(tmp_path / "project")
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")

    try:
        config = RunConfig(dataset=1, model="resnet18")
        (store.path(1) / "config.yaml").write_text(config.to_yaml(), encoding="utf-8")
        store.set_export(1, "onnx", status="running", cancelling=True)
        monkeypatch.setattr(export_module, "get_model", lambda model_id: get_model("resnet18"))
        monkeypatch.setattr(runner.environment, "ensure", Raises(Cancelled()))
        runner._export(1, 1, "onnx", SimpleNamespace(check=lambda: None))
        entry = store.get(1)["exports"]["onnx"]
        assert entry["status"] == "cancelled" and entry["cancelling"] is False
    finally:
        runner.shutdown()


def test_a_queued_export_whose_job_is_gone_is_marked_cancelled(tmp_path):
    store = own_model(tmp_path / "project")
    runner = TrainingRunner(tmp_path, lambda project_id: tmp_path / "project")
    try:
        store.set_export(1, "onnx", status="queued", job="lost")
        assert runner.cancel_export(1, 1, "onnx")["exports"]["onnx"]["status"] == "cancelled"
        with pytest.raises(ModelNotFound):
            runner.cancel_export(1, 9, "onnx")
    finally:
        runner.shutdown()


def test_a_missing_weights_file_fails_with_a_code_the_interface_translates(tmp_path):
    store = own_model(tmp_path / "project")
    ModelExports._export_failed(store, 1, "onnx", "missing", "export_weights_missing")
    assert store.get(1)["exports"]["onnx"]["error_code"] == "export_weights_missing"


def test_the_code_and_values_of_a_failure_reach_the_card(tmp_path):
    store = own_model(tmp_path / "project")
    part = store.path(1) / ".checking-model.onnx"
    part.write_bytes(b"half")
    ModelExports._export_failed(store, 1, "onnx", "no", "export_task_unavailable", {"task": "anomaly"})
    entry = store.get(1)["exports"]["onnx"]
    assert entry["error_code"] == "export_task_unavailable" and entry["error_params"] == {"task": "anomaly"}
    assert not part.exists(), "the file being checked is removed with the partial one"


def test_a_runner_error_keeps_its_code_on_the_failed_card(tmp_path, monkeypatch):
    client, state, runner = saved_model_project(tmp_path, images=6)
    try:
        monkeypatch.setattr(
            runner, "_run_export", Raises(RunnerError("Out of memory", "host_out_of_memory", {"x": 1}))
        )
        runner._export(1, 1, "onnx", SimpleNamespace(check=lambda: None))
        entry = ModelStore(state.store.dir(1)).get(1)["exports"]["onnx"]
    finally:
        runner.shutdown()
    assert entry["status"] == "failed" and entry["error_code"] == "host_out_of_memory"
    assert entry["error_params"] == {"x": 1}
