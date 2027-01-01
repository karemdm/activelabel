"""spec"""

import copy
from pathlib import Path

import pytest
from api_client import make_client, upload
from raisers import Raises
from runner_cases import _flips, _pose_version, composite, detection_version, new_run, record_devices
from sample_images import make_image
from training_fakes import finished, wait_for

from activelabel.datasets.store import DatasetStore
from activelabel.images.manifest import Manifest
from activelabel.labels.geometry import pose_box as annotator_box
from activelabel.labels.model import AnnotationSet, Label, save_annotations
from activelabel.labels.tasks import Task
from activelabel.training.catalog.augmentations import AugmentationError, preset
from activelabel.training.catalog.registry import get_model
from activelabel.training.environment.processes import RunnerError
from activelabel.training.runs import children as run_children
from activelabel.training.runs import spec as runs_spec
from activelabel.training.runs.config import RunConfig, validate
from activelabel.training.runs.spec import _objects, build_spec, pose_box, val_image_count
from activelabel.training.runs.store import RunStore


def test_build_spec_parts_and_folds(setup):
    _, state, _ = setup
    project_dir = state.store.dir(1)
    store = DatasetStore(project_dir)
    model = get_model("resnet18")
    run_dir = project_dir / "runs" / "r1"
    spec = build_spec(project_dir, RunConfig(dataset=1, model="resnet18"), model, run_dir, store.read(1))
    assert spec["classes"] == ["a", "b"] and spec["start"] == "transfer" and spec["params"]["epochs"] == 10
    assert all(Path(i["path"]).is_absolute() and i["label"] in (0, 1) for i in spec["parts"]["train"])
    assert spec["fold"] is None and spec["metric"] == "accuracy" and spec["lower_is_better"] is False
    folded = store.read(2)
    config = RunConfig(dataset=2, model="resnet18", fold=1)
    spec = build_spec(project_dir, config, model, run_dir, folded)
    assert len(spec["parts"]["val"]) == len(folded["folds"][1]) and spec["fold"] == 1
    assert len(spec["parts"]["train"]) == len(folded["folds"][0])
    config = RunConfig(dataset=2, model="resnet18", fold="all")
    with pytest.raises(RunnerError, match="one child at a time"):
        build_spec(project_dir, config, model, run_dir, folded)


def test_build_spec_augmentations(setup):
    _, state, _ = setup
    project_dir = state.store.dir(1)
    version = DatasetStore(project_dir).read(1)
    model = get_model("resnet18")
    run_dir = project_dir / "runs" / "r1"
    default = build_spec(project_dir, RunConfig(dataset=1, model="resnet18"), model, run_dir, version)
    assert default["augmentations"] == preset("light", "classification")
    strong = RunConfig(dataset=1, model="resnet18", params={"augmentation": "strong"})
    spec = build_spec(project_dir, strong, model, run_dir, version)
    assert spec["augmentations"] == preset("strong", "classification")
    custom = validate(
        RunConfig(dataset=1, model="resnet18", augmentations=[{"name": "blur"}]), "classification"
    )
    spec = build_spec(project_dir, custom, model, run_dir, version)
    assert spec["augmentations"] == [{"name": "blur", "params": {"p": 0.2, "sigma_max": 1.5}}]


def test_val_image_count_reads_the_part_or_the_fold_of_the_best_child(setup):
    _, state, _ = setup
    project = state.store.dir(1)
    store = RunStore(project)
    data = DatasetStore(project)
    single = new_run(state)
    assert val_image_count(project, store, single) == len(data.read(1)["parts"]["val"])
    folded = composite(state, dataset=2, mode="single", fold=1)
    assert val_image_count(project, store, folded) == len(data.read(2)["folds"][1])
    store.update(single, best_child="c1")  # a grid run asks its best child (missing here: no answer)
    assert val_image_count(project, store, single) is None
    gone = composite(state, dataset=99)
    assert val_image_count(project, store, gone) is None


def test_pose_box_holds_the_stored_box_and_every_visible_point():
    inside = Label("p", bbox=[0.1, 0.1, 0.5, 0.5], keypoints=[[0.2, 0.2, 2], [0.3, 0.3, 1]])
    assert pose_box(inside) == [0.1, 0.1, 0.5, 0.5]
    moved = Label("p", bbox=[0.1, 0.1, 0.2, 0.2], keypoints=[[0.8, 0.7, 2], [0.9, 0.9, 0]])  # hidden: ignored
    assert pose_box(moved) == pytest.approx([0.1, 0.1, 0.7, 0.6])
    unboxed = [[0.2, 0.4, 2], [0.6, 0.5, 2]]  # no stored box: the annotator's box, with its margin (#4374)
    assert pose_box(Label("p", keypoints=unboxed)) == pytest.approx(annotator_box(unboxed))
    assert pose_box(Label("p", keypoints=[[0.0, 0.0, 0]])) is None
    flat = Label("p", bbox=[0.5, 0.5, 0.0, 0.0], keypoints=[[0.5, 0.5, 2], [0.0, 0.0, 0]])
    assert pose_box(flat) == pytest.approx([0.49, 0.49, 0.02, 0.02])  # #4311: a flat box gets a margin
    in_line = Label("p", keypoints=[[0.2, 0.5, 2], [0.6, 0.5, 2]])
    assert pose_box(in_line)[3] > 0  # points in a line: the height gets the least margin


def test_instance_objects_carry_no_stored_box_and_detection_keeps_it():
    ring = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]]
    own = [{"label": "cat", "bbox": [0.3, 0.3, 0.1, 0.1], "polygons": [ring]}]
    assert _objects(own, ["cat"], "instance", None) == [{"label": 0, "polygons": [ring]}]
    assert _objects(own, ["cat"], "detection", None) == [{"label": 0, "bbox": [0.3, 0.3, 0.1, 0.1]}]


def test_build_spec_carries_the_device(setup):
    _, state, _ = setup
    project_dir = state.store.dir(1)
    version = DatasetStore(project_dir).read(1)
    model, run_dir, config = (
        get_model("resnet18"),
        project_dir / "runs" / "r1",
        RunConfig(dataset=1, model="resnet18"),
    )
    assert build_spec(project_dir, config, model, run_dir, version)["device"] == "auto"
    assert build_spec(project_dir, config, model, run_dir, version, "cpu")["device"] == "cpu"
    assert build_spec(project_dir, config, model, run_dir, version, device="cuda:1")["device"] == "cuda:1"


def test_a_run_trains_on_the_device_it_was_given(setup, monkeypatch):
    _, state, runner = setup
    seen = record_devices(monkeypatch)
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=1, model="resnet18", params={"epochs": 2}, metric="accuracy")
    n = store.create(config, "cpu")["number"]
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == ["cpu"]


def test_a_run_without_a_device_choice_uses_auto(setup, monkeypatch):
    _, state, runner = setup
    seen = record_devices(monkeypatch)
    store = RunStore(state.store.dir(1))
    n = new_run(state, epochs=2)
    store.update(n, device_choice=None)  # a run made before the device existed
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == ["auto"]


def test_the_children_of_a_grid_use_the_device_of_the_run(setup, monkeypatch):
    _, state, runner = setup
    seen = record_devices(monkeypatch)
    store = RunStore(state.store.dir(1))
    config = RunConfig(
        dataset=1,
        model="resnet18",
        metric="accuracy",
        mode="grid",
        params={"epochs": 2},
        grid={"score": [0.3, 0.9]},
    )
    n = store.create(config, "cpu")["number"]
    runner.enqueue(1, n)
    assert wait_for(finished(store, n))["status"] == "done"
    assert seen == ["cpu", "cpu"]


def test_digest_ignores_folder_device_and_resume():
    spec = {"model": "m", "params": {"lr": 0.1}, "output_dir": "a", "device": "cpu"}
    same = runs_spec.spec_digest(
        {**spec, "output_dir": "b", "device": "cuda:0", "resume": True, "digest": "x"}
    )
    assert runs_spec.spec_digest(spec) == same
    assert runs_spec.spec_digest({**spec, "params": {"lr": 0.2}}) != same


def test_options_added_later_keep_the_digest_of_older_runs_at_their_default():
    """A run stopped before an option existed still resumes while the option keeps its default (#319)."""
    old = {"model": "m", "params": {"lr": 0.1}}
    neutral = {"accumulate": 1}
    now = {"model": "m", "params": {"lr": 0.1, "accumulate": 1}}
    assert runs_spec.spec_digest(now, neutral) == runs_spec.spec_digest(old)
    changed = {"model": "m", "params": {"lr": 0.1, "accumulate": 4}}
    assert runs_spec.spec_digest(changed, neutral) != runs_spec.spec_digest(old)


def _check_items_code(model, parts, unusable=()):
    """The code and params of the error ``_check_items`` raises.

    Args:
        model: the model the run uses.
        parts: the items of each part.
        unusable: the images whose labels are unusable.

    Returns:
        The error code and its params.
    """
    with pytest.raises(RunnerError) as info:
        runs_spec._check_items(parts, 0, 0, list(unusable), model)
    return info.value.code, info.value.params


def test_check_items_refuses_empty_parts_and_unusable_labels_with_a_code():
    """An empty train or validation part, or labels with no trainable shape, stop the run with a code."""
    model = get_model("resnet18")
    item = [{"id": "a"}]

    assert _check_items_code(model, {"train": [], "val": item}) == ("run_train_empty", {})
    assert _check_items_code(model, {"train": item, "val": []}) == ("run_val_empty", {})
    assert _check_items_code(model, {"train": item, "val": item}, ["x", "y"]) == (
        "run_labels_unusable",
        {"count": 2, "kind": model.task_kind, "examples": "x, y"},
    )


def test_build_spec_refuses_images_missing_or_changed_on_disk_with_a_code(setup):
    """#620: a file deleted or replaced after the import stops the run with a translatable code."""
    _, state, _ = setup
    project_dir = state.store.dir(1)
    version = DatasetStore(project_dir).read(1)
    model = get_model("resnet18")
    run_dir = project_dir / "runs" / "r1"
    manifest = Manifest(project_dir)
    first = manifest.get(version["parts"]["train"][0])
    path = manifest.file_path(first)
    original = path.read_bytes()
    path.write_bytes(original + b"edited")
    with pytest.raises(RunnerError) as info:
        build_spec(project_dir, RunConfig(dataset=1, model="resnet18"), model, run_dir, version)
    assert (info.value.code, info.value.params) == ("dataset_images_changed", {"count": 1})
    path.unlink()
    with pytest.raises(RunnerError) as info:
        build_spec(project_dir, RunConfig(dataset=1, model="resnet18"), model, run_dir, version)
    assert (info.value.code, info.value.params) == ("dataset_images_missing", {"count": 1})
    path.write_bytes(original)
    assert build_spec(project_dir, RunConfig(dataset=1, model="resnet18"), model, run_dir, version)


def test_build_spec_of_a_regression_model_gives_the_values_of_each_target(tmp_path):
    """#619: one number per target (None where missing); an image without values is left out."""
    client, state = make_client(tmp_path)
    made = client.post("/api/projects", json={"name": "R", "task": "regression", "classes": ["age", "h"]})
    assert made.status_code == 200
    paths = [make_image(tmp_path / "src" / f"{k}.png", seed=k, fmt="PNG") for k in range(30)]
    assert upload(client, 1, paths).status_code == 200
    ids = [r.id for r in state.manifest(1).all()]
    images = {
        i: [Label("age", value=float(k))] + ([Label("h", value=1.5)] if k % 2 else [])
        for k, i in enumerate(ids)
    }
    save_annotations(state.store.dir(1), AnnotationSet(Task.REGRESSION, ["age", "h"], images, {}))
    assert client.post("/api/projects/1/datasets", json={}).status_code == 200
    project_dir = state.store.dir(1)
    model = get_model("reg_resnet18")
    spec = build_spec(
        project_dir,
        RunConfig(dataset=1, model="reg_resnet18"),
        model,
        project_dir / "runs" / "r1",
        DatasetStore(project_dir).read(1),
    )
    assert spec["task"] == "regression" and spec["metric"] == "rmse" and spec["lower_is_better"] is True
    assert spec["model"] == "resnet18" and spec["classes"] == ["age", "h"]
    rows = [i["values"] for p in spec["parts"].values() for i in p]
    assert len(rows) == 30 and all(r[0] is not None and r[1] in (None, 1.5) for r in rows)
    assert {"random_resized_crop", "mixup"}.isdisjoint(t["name"] for t in spec["augmentations"])
    checked = validate(
        RunConfig.from_dict({"dataset": 1, "model": "reg_resnet18", "metric": "r2"}), "regression"
    )
    assert checked.metric == "r2"


def _flip_pairs_config(pairs):
    """The checked config of a keypoints run that flips with ``pairs``."""
    given = [{"name": "hflip", "params": {"flip_pairs": pairs}}]
    return validate(
        RunConfig(
            dataset=1,
            model="keypointrcnn_resnet50_fpn",
            params={"augmentation": "custom"},
            augmentations=given,
        ),
        "keypoints",
    )


def test_build_spec_flip_pair_must_name_a_point_the_labels_have(setup):
    """Flip pairs that name a point past the labels' points stop the run before it starts (#524)."""
    _, state, _ = setup
    project_dir = state.store.dir(1)
    version = copy.deepcopy(DatasetStore(project_dir).read(1))
    images = [i for part in version["parts"].values() for i in part]
    pose = {"label": "a", "bbox": [0.1, 0.1, 0.5, 0.5], "keypoints": [[0.2, 0.2, 2], [0.4, 0.4, 2]]}
    version["labels"] = {i: [dict(pose)] for i in images}
    model = get_model("keypointrcnn_resnet50_fpn")
    run_dir = project_dir / "runs" / "r1"

    config = _flip_pairs_config
    spec = build_spec(project_dir, config([[0, 1]]), model, run_dir, version)
    assert spec["num_keypoints"] == 2
    assert spec["keypoint_sigmas"] == [0.07, 0.07]  # the default tolerance of each point (#878)
    with pytest.raises(RunnerError, match="name point 5, but the labels have 2 points"):
        build_spec(project_dir, config([[0, 5]]), model, run_dir, version)


def test_build_spec_flips_with_the_pairs_of_the_dataset_version(setup):
    """Presets and flips without pairs of their own use the project's pairs frozen in the version (#315)."""
    _, state, _ = setup
    project_dir = state.store.dir(1)
    model = get_model("keypointrcnn_resnet50_fpn")
    run_dir = project_dir / "runs" / "r1"
    schema = {"names": ["a", "b", "c"], "flip_pairs": [[0, 2]], "skeleton": []}
    version = _pose_version(project_dir, schema)

    preset = validate(
        RunConfig(dataset=1, model="keypointrcnn_resnet50_fpn", params={"augmentation": "standard"}),
        "keypoints",
    )
    assert _flips(build_spec(project_dir, preset, model, run_dir, version)) == [[[0, 2]]]

    bare = [{"name": "hflip"}]
    custom = validate(
        RunConfig(dataset=1, model="keypointrcnn_resnet50_fpn", augmentations=bare), "keypoints"
    )
    assert _flips(build_spec(project_dir, custom, model, run_dir, version)) == [[[0, 2]]]

    own = [{"name": "hflip", "params": {"flip_pairs": [[0, 1]]}}]
    override = validate(
        RunConfig(dataset=1, model="keypointrcnn_resnet50_fpn", augmentations=own), "keypoints"
    )
    assert _flips(build_spec(project_dir, override, model, run_dir, version)) == [[[0, 1]]]


def test_build_spec_without_project_pairs_leaves_the_preset_flip_out_and_refuses_a_bare_flip(setup):
    _, state, _ = setup
    project_dir = state.store.dir(1)
    model = get_model("keypointrcnn_resnet50_fpn")
    run_dir = project_dir / "runs" / "r1"
    for keypoints in (None, {"names": ["a", "b", "c"], "flip_pairs": None, "skeleton": []}):
        version = _pose_version(project_dir, keypoints)
        preset = validate(
            RunConfig(dataset=1, model="keypointrcnn_resnet50_fpn", params={"augmentation": "strong"}),
            "keypoints",
        )
        assert _flips(build_spec(project_dir, preset, model, run_dir, version)) == []
        custom = validate(
            RunConfig(dataset=1, model="keypointrcnn_resnet50_fpn", augmentations=[{"name": "hflip"}]),
            "keypoints",
        )
        with pytest.raises(AugmentationError) as caught:
            build_spec(project_dir, custom, model, run_dir, version)
        assert caught.value.code == "augmentation_flip_pairs_required"


def test_build_spec_ignores_a_schema_that_names_another_number_of_points(setup):
    _, state, _ = setup
    project_dir = state.store.dir(1)
    version = _pose_version(project_dir, {"names": ["a", "b"], "flip_pairs": [[0, 1]], "skeleton": []})
    model = get_model("keypointrcnn_resnet50_fpn")
    preset = validate(
        RunConfig(dataset=1, model="keypointrcnn_resnet50_fpn", params={"augmentation": "standard"}),
        "keypoints",
    )
    assert _flips(build_spec(project_dir, preset, model, project_dir / "runs" / "r1", version)) == []


def test_a_run_without_tiles_records_none(setup):
    client, state, runner = setup
    version = detection_version(client, state)
    store = RunStore(state.store.dir(1))
    config = RunConfig(dataset=version, model="fasterrcnn_mobilenet_v3_large_fpn", metric="map50_95")
    n = store.create(config)["number"]
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert run["status"] == "done" and "tiling" not in run
    assert {"tile_size", "tile_overlap", "tile_min_visible"} <= set(runs_spec.LATER_OPTIONS)


def test_a_child_that_cannot_be_prepared_stops_the_grid(setup, monkeypatch):
    _, state, runner = setup
    store = RunStore(state.store.dir(1))

    missing = Raises(RunnerError("Images are missing.", "dataset_images_missing", {"count": 2}))
    monkeypatch.setattr(run_children, "build_spec", missing)
    n = composite(state, mode="grid", grid={"score": [0.3, 0.9]})
    runner.enqueue(1, n)
    run = wait_for(finished(store, n))
    assert [c["status"] for c in run["children"]] == ["failed", "skipped"]
    assert (run["error_code"], run["error_params"]) == ("dataset_images_missing", {"count": 2})


def test_recorded_packages_are_the_pinned_ones_pillow_numpy_and_opencv():
    installed = {
        "Ultralytics": "8.4.1",
        "torch": "2.0",
        "Pillow": "10",
        "opencv-python-headless": "4.9",
        "segmentation_models_pytorch": "0.5",
        "requests": "2",
    }
    assert runs_spec.recorded_packages(installed) == {
        "opencv-python-headless": "4.9",
        "pillow": "10",
        "segmentation_models_pytorch": "0.5",
        "torch": "2.0",
        "ultralytics": "8.4.1",
    }
    assert runs_spec.recorded_packages({}) == {}


def test_environment_text_is_a_sorted_freeze():
    assert runs_spec.environment_text({"b": "2", "A": "1"}) == "A==1\nb==2\n"
    assert runs_spec.environment_text({}) == ""


def test_segmentation_objects_carry_their_holes():
    ring, hole = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5]], [[0.3, 0.15], [0.45, 0.15], [0.45, 0.3]]
    own = [{"label": "cat", "polygons": [ring], "holes": [hole]}]
    for kind in ("instance", "semantic"):
        assert _objects(own, ["cat"], kind, None) == [{"label": 0, "polygons": [ring], "holes": [hole]}]
