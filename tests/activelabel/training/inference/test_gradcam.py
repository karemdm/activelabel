import json

import pytest
from training_fakes import FAKE_GRADCAM, saved_model_project, wait_for

from activelabel.core.errors import CodedError
from activelabel.datasets.store import DatasetStore
from activelabel.training.inference import gradcam
from activelabel.training.models.store import ModelNotFound, ModelStore
from activelabel.training.runs.config import RunConfig

FINISHED = ("done", "failed", "cancelled")


def config_of(project_dir):
    return RunConfig.from_yaml((ModelStore(project_dir).path(1) / "config.yaml").read_text(encoding="utf-8"))


@pytest.fixture
def project(tmp_path):
    """A classification project with a saved resnet18 m1 and a fake Grad-CAM worker."""
    client, state, runner = saved_model_project(tmp_path, images=8)
    (tmp_path / "gradcam.py").write_text(FAKE_GRADCAM)
    yield client, state, runner, state.store.dir(1)
    runner.shutdown()


def finished(project_dir):
    return lambda: gradcam.store(project_dir).read().get("status") in FINISHED


def block(runner):
    """Occupy the CPU lane (the maps' own) until the returned gate gets an item."""
    gate: list[bool] = []
    runner.enqueue_tool(
        1, "block", lambda progress: wait_for(lambda: progress.check() or gate, 30), device="cpu"
    )
    return gate


def test_maps_wait_in_the_cpu_lane_on_a_computer_with_a_gpu(project):
    """The worker computes on the CPU: in the lane of the GPU the maps waited for every training there."""
    client, state, runner, project_dir = project
    runner._gpus = (1, False)  # an NVIDIA GPU: ``auto`` is the lane cuda:0
    queued = gradcam.start(runner, state.project(1), project_dir, 1, "val", 2)
    assert runner.tool_job(queued["job"]).device == "cpu"
    wait_for(finished(project_dir))
    assert gradcam.state_of(runner, project_dir)["status"] == "done"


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


def test_a_regression_model_is_refused_for_its_task_kind_not_its_family(project, monkeypatch):
    client, state, runner, project_dir = project
    card = ModelStore(project_dir).get(1)
    monkeypatch.setattr(ModelStore, "get", lambda self, n: {**card, "model": "reg_mobilenet_v3_small"})
    with pytest.raises(CodedError) as refused:
        gradcam.explained_model(project_dir, 1)
    assert refused.value.code == "gradcam_classification_only" and "MobileNet" not in str(refused.value)
    assert not gradcam.explains({**card, "model": "reg_mobilenet_v3_small"})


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


def test_only_the_wrong_images_are_asked_of_the_worker_among_the_whole_part(project):
    client, state, runner, project_dir = project
    queued = gradcam.start(runner, state.project(1), project_dir, 1, "val", 1, pick="wrong")
    wait_for(finished(project_dir))
    spec = json.loads((ModelStore(project_dir).path(1) / "gradcam_spec.json").read_text())
    assert spec["only_wrong"] is True and spec["count"] == 1
    # every image of the part: the worker keeps the wrong ones
    assert len(spec["items"]) == queued["total"] >= 1
    assert gradcam.store(project_dir).read()["pick"] == "wrong"


def test_images_are_chosen_by_their_file_names(project):
    client, state, runner, project_dir = project
    named = gradcam.items_of(project_dir, config_of(project_dir), "val", None)
    first = named[0]["name"]
    names = [f" {first.upper()} ", "x.png"]
    queued = gradcam.start(runner, state.project(1), project_dir, 1, "val", 5, pick="names", names=names)
    assert queued["missing"] == ["x.png"] and queued["total"] == 1
    wait_for(finished(project_dir))
    spec = json.loads((ModelStore(project_dir).path(1) / "gradcam_spec.json").read_text())
    assert [item["name"] for item in spec["items"]] == [first] and spec["only_wrong"] is False


def test_a_count_over_the_limit_is_refused_not_cut(project):
    client, state, runner, project_dir = project
    with pytest.raises(CodedError) as over:
        gradcam.start(runner, state.project(1), project_dir, 1, "val", gradcam.MAX_COUNT + 1)
    assert over.value.code == "gradcam_count_invalid" and over.value.params == {"max": gradcam.MAX_COUNT}


def test_forget_keeps_the_maps_of_another_model(project):
    client, state, runner, project_dir = project
    gradcam.start(runner, state.project(1), project_dir, 1, "val", 1)
    wait_for(finished(project_dir))
    assert gradcam.forget(project_dir, 2) is False and gradcam.pictures(project_dir).is_dir()
    assert gradcam.forget(project_dir, 1) is True and not gradcam.pictures(project_dir).exists()


def test_only_classifiers_with_a_target_layer_are_explained(project):
    client, state, runner, project_dir = project
    card = ModelStore(project_dir).get(1)
    assert gradcam.explains(card) is True
    assert gradcam.explains({**card, "model": "yolo26n-cls"}) is False
    assert gradcam.explains({**card, "source": "public"}) is False
    assert gradcam.explains({**card, "model": "nothing"}) is False


def test_a_name_matches_with_or_without_its_folder():
    assert gradcam.keys_of("Petunia/Train_1.JPG") == {"petunia/train_1.jpg", "train_1.jpg"}
    assert gradcam.keys_of("a.png") == {"a.png"}


def test_maps_queued_when_the_version_is_deleted_use_its_kept_parts(project):
    client, state, runner, project_dir = project
    gate = block(runner)
    gradcam.start(runner, state.project(1), project_dir, 1, "val", 2)
    DatasetStore(project_dir).delete(config_of(project_dir).dataset)
    gate.append(True)
    wait_for(finished(project_dir))
    data = gradcam.state_of(runner, project_dir)
    assert data["status"] == "done" and data["images"], data


def test_maps_whose_images_are_gone_fail_with_a_reason_instead_of_an_empty_done(project):
    client, state, runner, project_dir = project
    gate = block(runner)
    gradcam.start(runner, state.project(1), project_dir, 1, "val", 2)
    version = config_of(project_dir).dataset
    (project_dir / "datasets" / f"v{version}.json").unlink()  # deleted before the parts were kept
    gate.append(True)
    wait_for(finished(project_dir))
    data = gradcam.state_of(runner, project_dir)
    assert data["status"] == "failed" and data["error_code"] == "gradcam_version_deleted", data
    assert data["error_params"] == {"version": version} and data["images"] == []
    with pytest.raises(CodedError) as gone:
        gradcam.start(runner, state.project(1), project_dir, 1, "val", 2)
    assert gone.value.code == "gradcam_version_deleted"


def test_deleting_an_image_takes_its_maps_out_of_the_last_maps(project):
    client, state, runner, project_dir = project
    gradcam.start(runner, state.project(1), project_dir, 1, "val", 2)
    wait_for(finished(project_dir))
    images = gradcam.store(project_dir).read()["images"]
    assert len(images) == 2
    gone, kept = images[0], images[1]
    files = {gone["files"]["predicted"], gone["files"].get("truth", "")} - {""}
    assert all((gradcam.pictures(project_dir) / name).is_file() for name in files)
    assert gradcam.forget_images(project_dir, [gone["id"], "not-an-image"]) == 1
    assert [i["id"] for i in gradcam.store(project_dir).read()["images"]] == [kept["id"]]
    assert not any(
        (gradcam.pictures(project_dir) / name).exists() for name in files - set(kept["files"].values())
    )
    assert (gradcam.pictures(project_dir) / kept["files"]["predicted"]).is_file()
    assert gradcam.forget_images(project_dir, [gone["id"]]) == 0
