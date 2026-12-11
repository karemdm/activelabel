from pathlib import Path

import pytest
from training_fakes import saved_model_project

from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.training.inference.export import EXPORT_PACKAGES, EXPORT_SCRIPT, ModelExports, check_image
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
