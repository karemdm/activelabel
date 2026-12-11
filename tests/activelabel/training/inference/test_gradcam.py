import json

import pytest
from training_fakes import FAKE_GRADCAM, saved_model_project, wait_for

from activelabel.core.errors import CodedError
from activelabel.training.inference import gradcam
from activelabel.training.models.store import ModelNotFound, ModelStore

FINISHED = ("done", "failed", "cancelled")


@pytest.fixture
def project(tmp_path):
    """A classification project with a saved resnet18 m1 and a fake Grad-CAM worker."""
    client, state, runner = saved_model_project(tmp_path, images=8)
    (tmp_path / "gradcam.py").write_text(FAKE_GRADCAM)
    yield client, state, runner, state.store.dir(1)
    runner.shutdown()


def finished(project_dir):
    return lambda: gradcam.store(project_dir).read().get("status") in FINISHED


def test_maps_are_drawn_for_the_first_images_of_a_part(project):
    client, state, runner, project_dir = project
    queued = gradcam.start(runner, state.project(1), project_dir, 1, "val", 2)
    assert queued["status"] in ("queued", "running") and queued["total"] >= 1
    wait_for(finished(project_dir))
    data = gradcam.state_of(runner, project_dir)
    assert data["status"] == "done", data
    spec = json.loads((ModelStore(project_dir).path(1) / "gradcam_spec.json").read_text())
    assert (
        spec["layer"] == "layer4" and spec["build"]["model"] == "resnet18" and spec["classes"] == ["a", "b"]
    )
    assert all(item["truth"] in ("a", "b") for item in spec["items"])
    first = data["images"][0]
    assert gradcam.picture(project_dir, first["files"]["predicted"]).read_bytes() == b"jpeg"
    assert not list(runner.tmp_root.glob("gradcam-*"))


def test_a_picture_the_maps_do_not_have_is_refused(project):
    client, state, runner, project_dir = project
    for name in ("../gradcam.json", "x_predicted.jpg", "x.png"):
        with pytest.raises(CodedError):
            gradcam.picture(project_dir, name)


def test_models_that_cannot_be_explained_are_refused_with_a_reason(project, monkeypatch):
    client, state, runner, project_dir = project
    with pytest.raises(ModelNotFound):
        gradcam.start(runner, state.project(1), project_dir, 9)
    with pytest.raises(CodedError) as wrong:
        gradcam.start(runner, state.project(1), project_dir, 1, "train")
    assert wrong.value.code == "gradcam_part_invalid"
    monkeypatch.setattr(gradcam, "target_layer", lambda spec: None)
    with pytest.raises(CodedError) as unsupported:
        gradcam.start(runner, state.project(1), project_dir, 1)
    assert unsupported.value.code == "gradcam_unsupported" and unsupported.value.params["arch"] == "ResNet"
    card = ModelStore(project_dir).get(1)
    monkeypatch.setattr(ModelStore, "get", lambda self, n: {**card, "source": "public"})
    with pytest.raises(CodedError) as public:
        gradcam.explained_model(project_dir, 1)
    assert public.value.code == "gradcam_not_trained"


def test_a_part_without_images_is_refused(project, monkeypatch):
    client, state, runner, project_dir = project
    monkeypatch.setattr(gradcam, "items_of", lambda *args: [])
    with pytest.raises(CodedError) as empty:
        gradcam.start(runner, state.project(1), project_dir, 1, "test")
    assert empty.value.code == "gradcam_no_images" and empty.value.params == {"part": "test"}


def test_a_failed_worker_is_recorded(project, monkeypatch):
    client, state, runner, project_dir = project
    monkeypatch.setattr(gradcam, "target_layer", lambda spec: "features")
    gradcam.start(runner, state.project(1), project_dir, 1)
    wait_for(finished(project_dir))
    data = gradcam.state_of(runner, project_dir)
    assert data["status"] == "failed" and "bad layer" in data["error"]


def test_maps_being_drawn_can_be_cancelled_and_refuse_another_start(project):
    client, state, runner, project_dir = project
    (ModelStore(project_dir).path(1) / "slow").write_text("")
    gradcam.start(runner, state.project(1), project_dir, 1)
    wait_for(lambda: gradcam.store(project_dir).read().get("done") == 1)
    with pytest.raises(CodedError) as busy:
        gradcam.start(runner, state.project(1), project_dir, 1)
    assert busy.value.code == "gradcam_running"
    gradcam.cancel(runner, 1, project_dir)
    wait_for(finished(project_dir))
    assert gradcam.store(project_dir).read()["status"] == "cancelled"
