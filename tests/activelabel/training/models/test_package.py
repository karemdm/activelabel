"""package"""

import hashlib
import io
import json
import zipfile

import pytest
from training_fakes import saved_model

from activelabel.training.models import package
from activelabel.training.models.own_models import new_card
from activelabel.training.models.store import ModelError, ModelNotFound, ModelStore


def test_a_package_has_the_card_the_files_and_a_hash_for_each_weights_file(setup, tmp_path):
    _, state, runner = setup
    number = saved_model(state, runner)
    store = ModelStore(state.store.dir(1))
    folder = store.path(number)
    (folder / "model.onnx").write_bytes(b"onnx")
    target = tmp_path / "m.zip"
    package.build_package(store, number, target)
    with zipfile.ZipFile(target) as archive:
        names = set(archive.namelist())
        card = json.loads(archive.read("model.json"))
        assert archive.read("best.pt") == (folder / "best.pt").read_bytes()
        readme = archive.read("README.txt").decode()
    assert {"model.json", "config.yaml", "results.json", "environment.txt", "best.pt", "model.onnx"} <= names
    assert "model.torchscript" not in names and "grid.yaml" not in names
    assert card["sha256"] == hashlib.sha256((folder / "best.pt").read_bytes()).hexdigest()
    assert card["exports"] == {"onnx": {"status": "done", "sha256": hashlib.sha256(b"onnx").hexdigest()}}
    assert not {"number", "current", "export_formats"} & set(card)
    assert card["package"]["format_version"] == package.PACKAGE_FORMAT and card["classes"] == ["a", "b"]
    assert "Classes, in this order: a, b" in readme and "one class with a score" in readme


def test_the_hash_is_filled_for_a_model_saved_before_the_card_had_one(setup, tmp_path):
    _, state, runner = setup
    number = saved_model(state, runner)
    store = ModelStore(state.store.dir(1))
    card = json.loads((store.path(number) / "model.json").read_text())
    del card["sha256"]
    (store.path(number) / "model.json").write_text(json.dumps(card))
    package.build_package(store, number, tmp_path / "m.zip")
    with zipfile.ZipFile(tmp_path / "m.zip") as archive:
        assert json.loads(archive.read("model.json"))["sha256"]


def test_a_model_without_files_or_trained_elsewhere_is_not_packed(setup, tmp_path):
    _, state, runner = setup
    store = ModelStore(state.store.dir(1))
    with pytest.raises(ModelNotFound):
        package.build_package(store, 9, tmp_path / "x.zip")
    own = store.add_own(new_card({"format": "hf", "hub": "a/b"}, {}, []), None)["number"]
    with pytest.raises(ModelError) as error:
        package.build_package(store, own, tmp_path / "x.zip")
    assert error.value.code == "model_not_packable"
    number = saved_model(state, runner)
    (store.path(number) / "best.pt").unlink()
    with pytest.raises(ModelError) as error:
        package.build_package(store, number, tmp_path / "x.zip")
    assert error.value.code == "model_file_missing"
    assert not package.packable({"source": "public"}) and package.packable({})


def test_the_package_is_a_download_of_the_zip_and_leaves_no_temporary_file(setup):
    client, state, runner = setup
    number = saved_model(state, runner)
    store = ModelStore(state.store.dir(1))
    response = client.get(f"/api/projects/1/models/{number}/package")
    assert response.status_code == 200 and response.headers["content-type"] == "application/zip"
    assert f"P-m{number}-package.zip" in response.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        assert archive.read("best.pt") == (store.path(number) / "best.pt").read_bytes()
    assert not list(store.dir.glob(".package-*"))
    own = store.add_own(new_card({"format": "hf", "hub": "a/b"}, {}, []), None)["number"]
    refused = client.get(f"/api/projects/1/models/{own}/package")
    assert refused.status_code == 400 and refused.json()["code"] == "model_not_packable"
    assert not list(store.dir.glob(".package-*"))


def test_the_readme_says_the_input_side_and_the_normalisation():
    torchvision = {
        "resize": "stretch",
        "exports": {"onnx": {"image_size": 224, "mean": [0.485], "std": [0.229]}},
    }
    side, values = package._input_lines(torchvision)
    assert side == "Input: an RGB image resized to 224x224 pixels with the resize policy stretch."
    assert (
        values == "Values: RGB values 0..1, then (value - mean) / std per channel: mean [0.485], std [0.229]."
    )
    detector = {"exports": {"onnx": {"image_size": 640, "mean": [], "std": []}}}
    assert "normalizes them itself" in package._input_lines(detector)[1]
    yolo = {"exports": {"onnx": {"image_size": 640, "exporter": "ultralytics"}}}
    assert package._input_lines(yolo)[1] == "Values: RGB values 0..1, no mean or std."
    letterboxed = package._input_lines({**yolo, "resize": "letterbox"})[0]
    assert letterboxed.endswith("letterbox (the photo centered, the bands filled with gray 114).")
    assert "RGB 124, 116, 104" in package._input_lines({**detector, "resize": "letterbox"})[0]
    bare = package._input_lines({})
    assert "image_size in best.pt" in bare[0] and "keys mean and std" in bare[1]


def test_the_readme_names_the_onnx_class_keys_only_with_an_onnx_export():
    with_onnx = package._readme({"task_kind": "detection", "exports": {"onnx": {"image_size": 320}}})
    assert "output_classes" in with_onnx
    assert "output_classes" not in package._readme({"task_kind": "detection"})
