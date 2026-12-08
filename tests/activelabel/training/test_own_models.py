"""Own models (#728): upload safety, what the files tell, the settings a person may change, the blocker."""

from __future__ import annotations

import io
import json
import struct
import zipfile
from pathlib import Path
from typing import Any

import pytest

from activelabel.labels.tasks import Task
from activelabel.training import own_models
from activelabel.training.own_models import OwnModelError

SYMLINK = 0o120777 << 16


def code_of(call: Any, *args: Any, **kwargs: Any) -> str:
    """The code of the OwnModelError a call raises."""
    with pytest.raises(OwnModelError) as caught:
        call(*args, **kwargs)
    return caught.value.code


def make_zip(path: Path, entries: dict[str, bytes], link: str | None = None) -> Path:
    """A zip with these entries (and a symbolic link entry named ``link``, when given)."""
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
        if link is not None:
            info = zipfile.ZipInfo(link)
            info.external_attr = SYMLINK
            archive.writestr(info, "target")
    return path


def make_safetensors(path: Path, header: dict[str, Any] | None = None) -> Path:
    """A safetensors file with one tensor of four bytes."""
    head = json.dumps(
        header or {"w": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}, separators=(",", ":")
    ).encode()
    path.write_bytes(struct.pack("<Q", len(head)) + head + b"\0\0\0\0")
    return path


def hf_entries(**extra: bytes) -> dict[str, bytes]:
    """The files of a small Hugging Face folder."""
    return {"config.json": b"{}", "model.safetensors": b"weights", **extra}


def ready_card(**changes: Any) -> dict[str, Any]:
    """An ONNX card whose settings, check, mapping and licence are all there."""
    card = own_models.new_card({"format": "onnx", "file": "model.onnx"}, {"licence": "MIT"})
    card.update(task_kind="detection", categories=["cat"], mapping={"cat": "a"}, classes=["a"])
    card["check"] = {"status": "done", "digest": own_models.run_digest(own_models.effective(card))}
    return {**card, **changes}


def own_card(**changes: Any) -> dict[str, Any]:
    """A just-added ONNX card (nothing set yet)."""
    return {**own_models.new_card({"format": "onnx", "file": "model.onnx"}, {}), **changes}


# --- file names and streams ---


@pytest.mark.parametrize(
    ("name", "suffix"),
    [
        ("a.pt", ".pt"),
        ("a.PTH", ".pt"),
        ("a.ckpt", ".pt"),
        ("w.safetensors", ".safetensors"),
        ("m.ONNX", ".onnx"),
        ("folder.zip", ".zip"),
        ("dir/sub/a.pt", ".pt"),
    ],
)
def test_format_suffix_accepts_the_known_kinds(name: str, suffix: str) -> None:
    assert own_models.format_suffix(name) == suffix


@pytest.mark.parametrize("name", ["model.bin", "run.py", "weights", "", "a.pt.exe", "m.h5"])
def test_format_suffix_refuses_other_files(name: str) -> None:
    assert code_of(own_models.format_suffix, name) == "own_model_file_type"


def test_save_stream_writes_the_upload(tmp_path: Path) -> None:
    target = tmp_path / "up.pt"
    assert own_models.save_stream(io.BytesIO(b"x" * 10), target) == 10
    assert target.read_bytes() == b"x" * 10


def test_save_stream_stops_at_the_limit_and_removes_the_partial_file(tmp_path: Path) -> None:
    target = tmp_path / "up.pt"
    assert code_of(own_models.save_stream, io.BytesIO(b"x" * 10), target, 5) == "own_model_too_large"
    assert not target.exists()


def test_save_stream_accepts_a_file_exactly_at_the_limit(tmp_path: Path) -> None:
    assert own_models.save_stream(io.BytesIO(b"x" * 5), tmp_path / "up.pt", 5) == 5


def test_save_stream_refuses_an_empty_upload(tmp_path: Path) -> None:
    target = tmp_path / "up.pt"
    assert code_of(own_models.save_stream, io.BytesIO(b""), target) == "own_model_empty"
    assert not target.exists()


# --- reading bytes only ---


def test_a_pt_zip_naming_ultralytics_modules_is_ultralytics(tmp_path: Path) -> None:
    path = make_zip(tmp_path / "a.pt", {"archive/data.pkl": b"\x80\x02cultralytics.nn.tasks\nDetectionModel"})
    assert own_models.is_ultralytics(path) is True


def test_a_pt_zip_without_those_names_is_a_checkpoint(tmp_path: Path) -> None:
    path = make_zip(tmp_path / "a.pt", {"archive/data.pkl": b"\x80\x02ccollections\nOrderedDict"})
    assert own_models.is_ultralytics(path) is False


def test_a_pt_zip_without_a_pickle_is_not_ultralytics(tmp_path: Path) -> None:
    path = make_zip(tmp_path / "a.pt", {"archive/other.bin": b"ultralytics.nn.tasks"})
    assert own_models.is_ultralytics(path) is False


def test_a_legacy_pt_that_is_not_a_zip_is_scanned_as_bytes(tmp_path: Path) -> None:
    (tmp_path / "yolo.pt").write_bytes(b"\x80\x02cultralytics.nn.tasks\n")
    (tmp_path / "plain.pt").write_bytes(b"\x80\x02ctorch\n")
    assert own_models.is_ultralytics(tmp_path / "yolo.pt") is True
    assert own_models.is_ultralytics(tmp_path / "plain.pt") is False


def test_safetensors_header_reads_the_json_only(tmp_path: Path) -> None:
    header = {"__metadata__": {"format": "pt"}, "w": {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}
    path = make_safetensors(tmp_path / "w.safetensors", header)
    assert own_models.safetensors_header(path) == header


@pytest.mark.parametrize(
    "content",
    [
        b"this is not a safetensors file at all",
        b"short",
        b"",
        struct.pack("<Q", 5) + b"{not]",  # a length that fits, then bad JSON
        struct.pack("<Q", 2) + b"[]",  # JSON, but not an object
        struct.pack("<Q", 1000) + b"{}",  # longer than the file
    ],
)
def test_safetensors_header_refuses_what_is_not_one(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / "w.safetensors"
    path.write_bytes(content)
    assert code_of(own_models.safetensors_header, path) == "own_model_unreadable"


# --- the zip of a Hugging Face folder ---


def test_extract_hf_zip_strips_the_one_top_folder(tmp_path: Path) -> None:
    make_zip(
        tmp_path / "m.zip",
        {f"model/{name}": data for name, data in hf_entries(**{"README.md": b"hi"}).items()},
    )
    total = own_models.extract_hf_zip(tmp_path / "m.zip", tmp_path / "out")
    assert sorted(p.name for p in (tmp_path / "out").iterdir()) == [
        "README.md",
        "config.json",
        "model.safetensors",
    ]
    assert total == 2 + len(b"weights") + 2


def test_extract_hf_zip_keeps_a_zip_of_loose_files(tmp_path: Path) -> None:
    make_zip(tmp_path / "m.zip", hf_entries())
    own_models.extract_hf_zip(tmp_path / "m.zip", tmp_path / "out")
    assert (tmp_path / "out" / "config.json").read_text() == "{}"


def test_extract_hf_zip_keeps_the_subfolders_below_the_top_one(tmp_path: Path) -> None:
    make_zip(tmp_path / "m.zip", {"m/config.json": b"{}", "m/w/model.safetensors": b"w"})
    own_models.extract_hf_zip(tmp_path / "m.zip", tmp_path / "out")
    assert (tmp_path / "out" / "w" / "model.safetensors").exists()


def test_extract_hf_zip_refuses_a_damaged_zip(tmp_path: Path) -> None:
    (tmp_path / "m.zip").write_bytes(b"not a zip")
    assert code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_unreadable"


@pytest.mark.parametrize("name", ["../x.json", "a/../../x.json", "/abs/x.json", "C:/x.json"])
def test_extract_hf_zip_refuses_unsafe_paths_before_writing_anything(tmp_path: Path, name: str) -> None:
    make_zip(tmp_path / "m.zip", {**hf_entries(), name: b"{}"})
    assert code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_unsafe"
    assert not (tmp_path / "out").exists()


def test_extract_hf_zip_refuses_a_symbolic_link(tmp_path: Path) -> None:
    make_zip(tmp_path / "m.zip", hf_entries(), link="alias.json")
    assert code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_unsafe"
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("name", ["model.py", "pytorch_model.bin", "weights.pt", "run.sh", "noext"])
def test_extract_hf_zip_refuses_code_and_pickled_weights(tmp_path: Path, name: str) -> None:
    make_zip(tmp_path / "m.zip", {**hf_entries(), name: b"x"})
    assert (
        code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_file_type"
    )
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize(
    "entries",
    [
        {"model.safetensors": b"w"},  # no config.json
        {"config.json": b"{}"},  # no weights
        {"readme.md": b"x"},
    ],
)
def test_extract_hf_zip_needs_config_and_weights(tmp_path: Path, entries: dict[str, bytes]) -> None:
    make_zip(tmp_path / "m.zip", entries)
    assert code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_not_hf"


def test_extract_hf_zip_refuses_too_many_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(own_models, "MAX_ZIP_FILES", 2)
    make_zip(tmp_path / "m.zip", hf_entries(**{"extra.txt": b"x"}))
    assert (
        code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_too_many"
    )


def test_extract_hf_zip_refuses_too_much_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(own_models, "MAX_UNZIPPED_BYTES", 5)
    make_zip(tmp_path / "m.zip", hf_entries())
    assert (
        code_of(own_models.extract_hf_zip, tmp_path / "m.zip", tmp_path / "out") == "own_model_zip_too_large"
    )


# --- what the JSON files of a Hugging Face folder say ---


def hf_folder(tmp_path: Path, config: Any, processor: Any = None) -> Path:
    (tmp_path / "config.json").write_text(json.dumps(config))
    if processor is not None:
        (tmp_path / "preprocessor_config.json").write_text(json.dumps(processor))
    return tmp_path


def test_hf_details_reads_kind_categories_and_input(tmp_path: Path) -> None:
    folder = hf_folder(
        tmp_path,
        {"architectures": ["ViTForImageClassification"], "id2label": {"10": "k", "2": "b", "0": "a"}},
        {"size": {"height": 224, "width": 224}, "image_mean": [0.5, 0.5, 0.5], "image_std": [0.2, 0.3, 0.4]},
    )
    assert own_models.hf_details(folder) == {
        "task_kind": "classification",
        "label": "ViTForImageClassification",
        "categories": ["a", "b", "k"],  # by the number, not by the text of the key
        "input": {"size": 224, "mean": [0.5, 0.5, 0.5], "std": [0.2, 0.3, 0.4]},
    }


@pytest.mark.parametrize(
    ("architecture", "kind"),
    [
        ("DetrForObjectDetection", "detection"),
        ("SegformerForSemanticSegmentation", "semantic"),
        ("BertModel", ""),
        ("Mask2FormerForUniversalSegmentation", ""),
    ],
)
def test_hf_details_kind_follows_the_architecture(tmp_path: Path, architecture: str, kind: str) -> None:
    folder = hf_folder(tmp_path, {"architectures": [architecture]})
    assert own_models.hf_details(folder)["task_kind"] == kind


def test_hf_details_takes_the_shortest_edge_or_a_plain_size(tmp_path: Path) -> None:
    assert own_models.hf_details(hf_folder(tmp_path, {}, {"size": {"shortest_edge": 256}}))["input"] == {
        "size": 256
    }
    assert own_models.hf_details(hf_folder(tmp_path, {}, {"size": 192}))["input"] == {"size": 192}


def test_hf_details_drops_values_that_do_not_fit(tmp_path: Path) -> None:
    processor = {"size": 8, "image_mean": [0.5, 0.5], "image_std": ["a", "b", "c"]}
    assert own_models.hf_details(hf_folder(tmp_path, {"id2label": {"x": "a"}}, processor)) == {
        "task_kind": "",
        "label": "",
        "categories": [],
        "input": {},
    }


def test_hf_details_of_a_folder_without_json_is_empty(tmp_path: Path) -> None:
    (tmp_path / "config.json").write_text("[1, 2]")
    assert own_models.hf_details(tmp_path)["task_kind"] == ""


# --- staging an upload ---


def test_stage_upload_of_an_onnx_file(tmp_path: Path) -> None:
    fields = own_models.stage_upload(io.BytesIO(b"onnx"), "Net.onnx", tmp_path)
    assert fields == {"format": "onnx", "file": "model.onnx"}
    assert (tmp_path / "files" / "model.onnx").read_bytes() == b"onnx"
    assert not (tmp_path / "upload.onnx").exists()


def test_stage_upload_of_safetensors_is_a_checkpoint(tmp_path: Path) -> None:
    source = make_safetensors(tmp_path / "src.safetensors")
    (tmp_path / "stage").mkdir()
    fields = own_models.stage_upload(io.BytesIO(source.read_bytes()), "w.safetensors", tmp_path / "stage")
    assert fields == {"format": "checkpoint", "file": "weights.safetensors"}


def test_stage_upload_refuses_a_fake_safetensors_file(tmp_path: Path) -> None:
    assert code_of(own_models.stage_upload, io.BytesIO(b"garbage garbage"), "w.safetensors", tmp_path) == (
        "own_model_unreadable"
    )


def test_stage_upload_tells_ultralytics_from_a_checkpoint(tmp_path: Path) -> None:
    yolo = make_zip(tmp_path / "y.pt", {"a/data.pkl": b"ultralytics.nn.tasks"})
    plain = make_zip(tmp_path / "p.pth", {"a/data.pkl": b"collections"})
    (tmp_path / "one").mkdir()
    (tmp_path / "two").mkdir()
    assert own_models.stage_upload(io.BytesIO(yolo.read_bytes()), "y.pt", tmp_path / "one") == {
        "format": "ultralytics",
        "file": "weights.pt",
    }
    assert own_models.stage_upload(io.BytesIO(plain.read_bytes()), "p.pth", tmp_path / "two") == {
        "format": "checkpoint",
        "file": "weights.pt",
    }


@pytest.mark.parametrize(
    ("pickle", "kind"),
    [
        (b"\x80\x02cultralytics.nn.tasks\nSegmentationModel\nq\x00", "instance"),  # protocol 2
        (b"\x8c\x14ultralytics.nn.tasks\x94\x8c\x08OBBModel\x94\x93", "obb"),  # protocol 4
        (b"cultralytics.nn.tasks\nPoseModel\n", "keypoints"),
        (b"cultralytics.nn.tasks\nClassificationModel\n", "classification"),
        (b"cultralytics.nn.tasks\nDetectionModel\n", "detection"),
        (b"cultralytics.nn.tasks\nRTDETRDetectionModel\n", ""),  # another network: not told
        (b"cultralytics.nn.tasks\nWorldModel\n", ""),
        (b"cultralytics.nn.tasks\nOBBModel\ncultralytics.nn.tasks\nPoseModel\n", ""),  # two: not told
        (b"ultralytics.nn.modules", ""),
    ],
)
def test_ultralytics_kind_reads_the_network_class_of_the_pickle(pickle: bytes, kind: str) -> None:
    assert own_models.ultralytics_kind(pickle) == kind


def test_stage_upload_tells_the_kind_of_an_ultralytics_network(tmp_path: Path) -> None:
    yolo = make_zip(tmp_path / "y.pt", {"a/data.pkl": b"\x80\x02cultralytics.nn.tasks\nOBBModel\n"})
    (tmp_path / "one").mkdir()
    assert own_models.stage_upload(io.BytesIO(yolo.read_bytes()), "y.pt", tmp_path / "one") == {
        "format": "ultralytics",
        "file": "weights.pt",
        "task_kind": "obb",
    }


def test_check_fits_refuses_oriented_boxes_outside_a_segmentation_project() -> None:
    obb = {"format": "ultralytics", "task_kind": "obb"}
    for project_type in (Task.DETECTION, Task.CLASSIFICATION, Task.KEYPOINTS):
        assert code_of(own_models.check_fits, obb, project_type) == "own_model_obb_project"
    own_models.check_fits(obb, Task.SEGMENTATION)
    own_models.check_fits({"format": "ultralytics", "task_kind": "instance"}, Task.DETECTION)  # told later
    own_models.check_fits({"format": "onnx"}, Task.DETECTION)


def test_detected_fields_keep_the_new_kinds_of_ultralytics_and_onnx() -> None:
    for fmt in ("ultralytics", "onnx"):
        card = {**own_card(), "format": fmt}
        for kind in ("instance", "obb"):
            assert own_models.detected_fields(card, {"task_kind": kind})["task_kind"] == kind


def test_stage_upload_of_a_zip_extracts_the_hf_folder_and_reads_it(tmp_path: Path) -> None:
    config = json.dumps({"architectures": ["DetrForObjectDetection"], "id2label": {"0": "cat"}}).encode()
    source = make_zip(tmp_path / "src.zip", {"m/config.json": config, "m/model.safetensors": b"w"})
    (tmp_path / "stage").mkdir()
    fields = own_models.stage_upload(io.BytesIO(source.read_bytes()), "m.zip", tmp_path / "stage")
    assert (fields["format"], fields["file"], fields["task_kind"], fields["categories"]) == (
        "hf",
        "hf",
        "detection",
        ["cat"],
    )
    assert (tmp_path / "stage" / "files" / "hf" / "config.json").exists()
    assert not (tmp_path / "stage" / "upload.zip").exists()


def test_stage_upload_refuses_other_files_before_reading_them(tmp_path: Path) -> None:
    assert code_of(own_models.stage_upload, io.BytesIO(b"x"), "evil.py", tmp_path) == "own_model_file_type"


@pytest.mark.parametrize("hub", ["org/name", "  org/name  ", "a.b/c-d_e"])
def test_check_hub_id_accepts_organisation_slash_name(hub: str) -> None:
    assert own_models.check_hub_id(hub) == hub.strip()


@pytest.mark.parametrize("hub", ["", "name", "a/b/c", "a b/c", "/name", "org/", "../x/y", "org/na me"])
def test_check_hub_id_refuses_other_forms(hub: str) -> None:
    assert code_of(own_models.check_hub_id, hub) == "own_model_hub_id"


# --- kinds and architectures ---


@pytest.mark.parametrize(
    ("project_type", "fmt", "kinds"),
    [
        (Task.SEGMENTATION, "onnx", ["instance", "obb", "semantic"]),
        (Task.SEGMENTATION, "ultralytics", ["instance", "obb"]),
        (Task.DETECTION, "ultralytics", ["detection"]),
        (Task.SEGMENTATION, "checkpoint", ["instance", "semantic"]),
        (Task.DETECTION, "hf", ["detection"]),
        (Task.CLASSIFICATION, "ultralytics", ["classification"]),
        (Task.KEYPOINTS, "hf", []),
        (Task.DETECTION, "unknown", []),
    ],
)
def test_kinds_for(project_type: Task, fmt: str, kinds: list[str]) -> None:
    assert own_models.kinds_for(project_type, fmt) == kinds


def test_architecture_accepts_a_catalogue_id_of_the_kind() -> None:
    assert own_models.architecture("resnet18", "classification").id == "resnet18"
    assert own_models.architecture("smp_unet_resnet34", "semantic").family == "smp"


@pytest.mark.parametrize(
    ("model_id", "kind"),
    [
        ("yolo26n", "detection"),  # another format
        ("hf_segformer_mit_b0", "semantic"),  # transformers has its own format
        ("resnet18", "detection"),  # wrong kind
        ("nope", "classification"),
        ("", "classification"),
    ],
)
def test_architecture_refuses_the_others(model_id: str, kind: str) -> None:
    assert code_of(own_models.architecture, model_id, kind) == "own_model_architecture"


# --- the settings ---


def test_check_input_fills_the_defaults() -> None:
    assert own_models.check_input({}) == {
        "mean": [0.485, 0.456, 0.406],
        "std": [0.229, 0.224, 0.225],
        "resize": "stretch",
    }
    assert own_models.check_input(None)["resize"] == "stretch"


def test_check_input_keeps_what_is_given() -> None:
    value = {"size": 320, "mean": [0, 0, 0], "std": [1, 1, 1], "resize": "letterbox"}
    assert own_models.check_input(value) == {
        "size": 320,
        "mean": [0.0, 0.0, 0.0],
        "std": [1.0, 1.0, 1.0],
        "resize": "letterbox",
    }
    assert "size" not in own_models.check_input({"size": ""})


@pytest.mark.parametrize("size", [8, 5000, "224", True, 224.5])
def test_check_input_refuses_a_bad_size(size: Any) -> None:
    assert code_of(own_models.check_input, {"size": size}) == "own_model_input_size"


@pytest.mark.parametrize(
    "value",
    [
        {"mean": [1, 2]},
        {"mean": "abc"},
        {"mean": [1, 2, "x"]},
        {"mean": [1e5, 0, 0]},
        {"mean": [float("nan"), 0, 0]},
        {"std": [1, 1, 0]},
        {"std": [1, 1, -1]},
    ],
)
def test_check_input_refuses_bad_normalisation(value: dict[str, Any]) -> None:
    assert code_of(own_models.check_input, value) == "own_model_normalisation"


def test_check_input_refuses_an_unknown_resize_policy() -> None:
    assert code_of(own_models.check_input, {"resize": "zoom"}) == "own_model_resize"


def test_check_categories_strips_the_names() -> None:
    assert own_models.check_categories([" cat", "dog "]) == ["cat", "dog"]


@pytest.mark.parametrize("value", [[], "cat", None, ["a", "a"], ["a", " "], ["a", " a"]])
def test_check_categories_refuses_empty_repeated_or_not_a_list(value: Any) -> None:
    assert code_of(own_models.check_categories, value) == "own_model_categories"


def test_check_categories_refuses_too_long_a_list(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(own_models, "MAX_CATEGORIES", 2)
    assert code_of(own_models.check_categories, ["a", "b", "c"]) == "own_model_categories"


def test_check_mapping_drops_empty_targets() -> None:
    assert own_models.check_mapping({"cat": "a", "dog": ""}, ["cat", "dog"], ["a"]) == {"cat": "a"}
    assert own_models.check_mapping(None, ["cat"], ["a"]) == {}


def test_check_mapping_refuses_unknown_categories_and_classes() -> None:
    assert code_of(own_models.check_mapping, {"bird": "a"}, ["cat"], ["a"]) == "mapping_unknown_category"
    assert code_of(own_models.check_mapping, {"cat": "z"}, ["cat"], ["a"]) == "mapping_unknown_class"


def test_check_settings_returns_only_the_given_fields() -> None:
    out = own_models.check_settings(own_card(), {"licence": " MIT ", "other": 1}, Task.DETECTION, ["a"])
    assert out == {"licence": "MIT"}


def test_check_settings_cuts_long_texts() -> None:
    out = own_models.check_settings(own_card(), {"label": "x" * 900}, Task.DETECTION, [])
    assert len(out["label"]) == own_models.MAX_TEXT


def test_check_settings_refuses_a_kind_the_project_does_not_have() -> None:
    assert code_of(
        own_models.check_settings, own_card(), {"task_kind": "detection"}, Task.CLASSIFICATION, []
    ) == ("own_model_kind")
    assert code_of(own_models.check_settings, own_card(), {"task_kind": "obb"}, Task.DETECTION, []) == (
        "own_model_kind"  # oriented boxes are polygons: a segmentation project only
    )
    out = own_models.check_settings(own_card(), {"task_kind": "obb"}, Task.SEGMENTATION, [])
    assert out == {"task_kind": "obb"}
    out = own_models.check_settings(own_card(), {"task_kind": "detection"}, Task.DETECTION, [])
    assert out == {"task_kind": "detection"}


def test_check_settings_empty_values_go_back_to_what_the_files_told() -> None:
    card = own_models.new_card({"format": "checkpoint", "file": "weights.pt"}, {})
    given = {"task_kind": "", "model": "", "categories": [], "input": {}, "num_keypoints": None}
    assert own_models.check_settings(card, given, Task.CLASSIFICATION, ["a"]) == {
        "task_kind": "",
        "model": "",
        "categories": [],
        "input": {},
        "num_keypoints": None,
        "mapping": {},
        "classes": [],
    }


def test_check_settings_names_the_architecture_of_a_checkpoint() -> None:
    card = own_models.new_card({"format": "checkpoint", "file": "weights.pt"}, {})
    out = own_models.check_settings(
        card, {"task_kind": "classification", "model": "resnet18"}, Task.CLASSIFICATION, []
    )
    assert out == {"task_kind": "classification", "model": "resnet18"}


def test_check_settings_architecture_is_checked_against_the_kind_in_force() -> None:
    card = own_models.new_card({"format": "checkpoint", "file": "weights.pt"}, {})
    card["detected"] = {"task_kind": "classification"}
    assert own_models.check_settings(card, {"model": "resnet18"}, Task.CLASSIFICATION, []) == {
        "model": "resnet18"
    }
    assert code_of(
        own_models.check_settings, card, {"model": "fasterrcnn_resnet50_fpn"}, Task.CLASSIFICATION, []
    ) == ("own_model_architecture")


def test_check_settings_ignores_the_architecture_of_other_formats() -> None:
    assert own_models.check_settings(own_card(), {"model": "resnet18"}, Task.DETECTION, []) == {}


@pytest.mark.parametrize("points", [0, 201, True, "3", 2.5])
def test_check_settings_refuses_a_bad_point_count(points: Any) -> None:
    assert code_of(own_models.check_settings, own_card(), {"num_keypoints": points}, Task.KEYPOINTS, []) == (
        "own_model_keypoints"
    )


def test_check_settings_takes_a_point_count_and_the_input() -> None:
    out = own_models.check_settings(
        own_card(), {"num_keypoints": 17, "input": {"size": 256}}, Task.KEYPOINTS, []
    )
    assert out["num_keypoints"] == 17 and out["input"]["size"] == 256 and out["input"]["resize"] == "stretch"


def test_check_settings_mapping_gives_the_classes_in_the_project_order() -> None:
    card = own_card(categories=["m1", "m2", "m3"])
    out = own_models.check_settings(
        card, {"mapping": {"m3": "c", "m1": "a", "m2": ""}}, Task.DETECTION, ["a", "b", "c"]
    )
    assert out["mapping"] == {"m3": "c", "m1": "a"} and out["classes"] == ["a", "c"]


def test_check_settings_mapping_uses_the_categories_the_files_told() -> None:
    card = own_card(detected={"categories": ["cat"]})
    out = own_models.check_settings(card, {"mapping": {"cat": "a"}}, Task.DETECTION, ["a"])
    assert out["classes"] == ["a"]
    assert code_of(own_models.check_settings, card, {"mapping": {"dog": "a"}}, Task.DETECTION, ["a"]) == (
        "mapping_unknown_category"
    )


def test_check_settings_new_categories_keep_the_pairs_that_still_exist() -> None:
    card = own_card(categories=["cat", "dog"], mapping={"cat": "a", "dog": "b"}, classes=["a", "b"])
    out = own_models.check_settings(card, {"categories": ["cat", "bird"]}, Task.DETECTION, ["a", "b"])
    assert out["categories"] == ["cat", "bird"]
    assert out["mapping"] == {"cat": "a"} and out["classes"] == ["a"]


def test_check_settings_categories_refused_when_repeated() -> None:
    assert code_of(own_models.check_settings, own_card(), {"categories": ["a", "a"]}, Task.DETECTION, []) == (
        "own_model_categories"
    )


# --- how the model runs ---


def test_effective_the_persons_value_wins_over_the_detected_one() -> None:
    card = own_card(
        task_kind="detection",
        detected={
            "task_kind": "classification",
            "categories": ["x"],
            "model": "resnet18",
            "num_keypoints": 5,
        },
    )
    full = own_models.effective(card)
    assert full["task_kind"] == "detection"
    assert (full["categories"], full["model"], full["num_keypoints"]) == (["x"], "resnet18", 5)
    assert card["categories"] == []  # the card itself is not changed


def test_effective_with_nothing_known_is_empty() -> None:
    full = own_models.effective(own_card())
    assert (full["task_kind"], full["model"], full["categories"], full["num_keypoints"]) == ("", "", [], None)


def test_effective_input_is_defaults_then_detected_then_the_persons() -> None:
    card = own_card(detected={"input": {"size": 224, "mean": [0.5, 0.5, 0.5]}}, input={"size": 320})
    assert own_models.effective(card)["input"] == {
        "mean": [0.5, 0.5, 0.5],
        "std": [0.229, 0.224, 0.225],
        "resize": "stretch",
        "size": 320,
    }


def test_effective_ultralytics_defaults_are_letterbox_without_normalisation() -> None:
    card = own_models.new_card({"format": "ultralytics", "file": "weights.pt"}, {})
    assert own_models.effective(card)["input"] == {
        "mean": [0.0, 0.0, 0.0],
        "std": [1.0, 1.0, 1.0],
        "resize": "letterbox",
    }


def test_detected_fields_keeps_valid_findings() -> None:
    card = own_models.new_card({"format": "checkpoint", "file": "weights.pt"}, {})
    found = {
        "task_kind": "classification",
        "categories": ["cat", "dog"],
        "model": "resnet18",
        "input": {"size": 224},
        "num_keypoints": 17,
        "outputs": 2,
        "label": "  ResNet  ",
    }
    assert own_models.detected_fields(card, found) == {
        "task_kind": "classification",
        "categories": ["cat", "dog"],
        "model": "resnet18",
        "input": {"size": 224},
        "num_keypoints": 17,
        "outputs": 2,
        "label": "ResNet",
    }


def test_detected_fields_drops_values_that_do_not_fit() -> None:
    card = own_models.new_card({"format": "ultralytics", "file": "weights.pt"}, {})
    found = {
        "task_kind": "semantic",  # not a kind of an Ultralytics model
        "categories": ["a", "a"],
        "model": "resnet18",  # only a checkpoint names an architecture
        "input": {"size": 8},
        "num_keypoints": 0,
        "outputs": "3",
    }
    assert own_models.detected_fields(card, found) == {}


@pytest.mark.parametrize(
    ("fmt", "model", "kept"),
    [
        ("checkpoint", "resnet18", True),
        ("checkpoint", "timm_resnet18", True),
        ("checkpoint", "smp_unet_resnet34", True),
        ("checkpoint", "yolo26n", False),
        ("checkpoint", "hf_segformer_mit_b0", False),
        ("checkpoint", "nope", False),
        ("onnx", "resnet18", False),
    ],
)
def test_detected_fields_names_an_architecture_only_for_allowed_families(
    fmt: str, model: str, kept: bool
) -> None:
    card = own_models.new_card({"format": fmt, "file": "x"}, {})
    assert ("model" in own_models.detected_fields(card, {"model": model})) is kept


def test_detected_fields_keeps_the_previous_findings_the_new_run_does_not_repeat() -> None:
    card = own_card(detected={"categories": ["cat"], "task_kind": "detection"})
    out = own_models.detected_fields(card, {"outputs": 3})
    assert (out["categories"], out["task_kind"], out["outputs"]) == (["cat"], "detection", 3)


def test_detected_fields_keeps_the_previous_input_when_a_run_reports_none() -> None:
    card = own_card(detected={"input": {"size": 224}})
    assert own_models.detected_fields(card, {"outputs": 3})["input"] == {"size": 224}


def test_run_digest_changes_with_what_changes_how_the_model_runs() -> None:
    base = own_card(task_kind="detection", categories=["a"])
    digest = own_models.run_digest(base)
    assert digest == own_models.run_digest(dict(base))
    for field, value in (
        ("categories", ["a", "b"]),
        ("task_kind", "classification"),
        ("model", "resnet18"),
        ("input", {"size": 320}),
        ("num_keypoints", 5),
        ("hub", "org/m"),
        ("format", "hf"),
    ):
        assert own_models.run_digest({**base, field: value}) != digest, field


def test_run_digest_ignores_the_mapping_the_licence_and_the_texts() -> None:
    base = own_card(task_kind="detection", categories=["a"])
    other = {**base, "mapping": {"a": "x"}, "classes": ["x"], "licence": "MIT", "label": "n", "note": "z"}
    assert own_models.run_digest(other) == own_models.run_digest(base)


def test_missing_settings_lists_what_is_unset() -> None:
    card = own_models.new_card({"format": "checkpoint", "file": "weights.pt"}, {})
    assert own_models.missing_settings(own_models.effective(card)) == ["task_kind", "model", "categories"]
    assert own_models.missing_settings(own_models.effective(own_card())) == ["task_kind", "categories"]


# --- the blocker ---


def test_a_ready_model_has_no_blocker() -> None:
    assert own_models.blocker(ready_card()) == ""


def test_blocker_settings_come_first() -> None:
    assert own_models.blocker(own_card()) == "settings"
    assert own_models.blocker(ready_card(categories=[])) == "settings"
    assert own_models.blocker(
        ready_card(mapping={}, licence="", check={"status": "failed"}, task_kind="")
    ) == ("settings")


def test_blocker_a_checkpoint_needs_its_architecture() -> None:
    card = ready_card(format="checkpoint", file="weights.pt", task_kind="classification")
    assert own_models.blocker(card) == "settings"


@pytest.mark.parametrize("check", [{}, {"status": "pending"}, {"status": "failed"}, {"status": "needs"}])
def test_blocker_check_when_it_did_not_work(check: dict[str, Any]) -> None:
    assert own_models.blocker(ready_card(check=check)) == "check"


def test_blocker_check_done_with_old_settings_does_not_count() -> None:
    old = ready_card()
    assert own_models.blocker({**old, "categories": ["cat", "dog"]}) == "check"


def test_blocker_check_holds_after_a_change_that_does_not_alter_the_run() -> None:
    assert own_models.blocker(ready_card(note="x", label="other")) == ""


def test_blocker_mapping_then_licence() -> None:
    assert own_models.blocker(ready_card(mapping={}, licence="")) == "mapping"
    assert own_models.blocker(ready_card(licence="")) == "licence"


# --- packages and new cards ---


@pytest.mark.parametrize(
    ("fmt", "expected"),
    [
        ("onnx", ("torch", "torchvision", "onnxruntime")),
        ("ultralytics", ("torch", "torchvision", "ultralytics")),
        ("hf", ("torch", "torchvision", "transformers")),
    ],
)
def test_packages_of_the_formats_that_name_theirs(fmt: str, expected: tuple[str, ...]) -> None:
    assert own_models.packages({"format": fmt}) == expected


def test_packages_of_a_checkpoint_follow_its_architecture() -> None:
    pt = {"format": "checkpoint", "file": "weights.pt"}
    assert own_models.packages({**pt, "model": "timm_resnet18"}) == ("torch", "torchvision", "timm")
    assert own_models.packages({**pt, "model": "smp_unet_resnet34"})[-1] == "segmentation-models-pytorch"
    assert own_models.packages({**pt, "model": ""}) == ("torch", "torchvision")
    assert own_models.packages({**pt, "model": "yolo26n"}) == (
        "torch",
        "torchvision",
    )  # not a checkpoint family


def test_packages_of_a_safetensors_checkpoint_add_safetensors() -> None:
    card = {"format": "checkpoint", "file": "weights.safetensors", "model": "resnet18"}
    assert own_models.packages(card) == ("torch", "torchvision", "safetensors")


def test_new_card_defaults() -> None:
    card = own_models.new_card(
        {"format": "onnx", "file": "model.onnx"}, {"label": " Mine ", "licence": "MIT"}
    )
    assert card["source"] == "own" and card["format"] == "onnx" and card["file"] == "model.onnx"
    assert (
        card["label"] == "Mine" and card["licence"] == "MIT" and card["origin"] == "" and card["note"] == ""
    )
    assert card["check"] == {"status": "pending"} and card["mapping"] == {} and card["classes"] == []
    assert card["task_kind"] == "" and card["model"] == "" and card["categories"] == []
    assert card["input"] == {} and card["num_keypoints"] is None and card["detected"] == {}
    assert card["hub"] is None and card["exports"] == {} and card["run"] is None


def test_new_card_keeps_what_the_files_told_apart_in_detected() -> None:
    fields = {
        "format": "hf",
        "file": "hf",
        "task_kind": "detection",
        "label": "DetrForObjectDetection",
        "categories": ["cat"],
        "input": {"size": 640},
    }
    card = own_models.new_card(fields, {})
    assert card["detected"] == {"task_kind": "detection", "categories": ["cat"], "input": {"size": 640}}
    assert card["task_kind"] == "" and card["categories"] == [] and card["label"] == "DetrForObjectDetection"


def test_new_card_label_falls_back_to_the_hub_id_the_file_name_then_the_format() -> None:
    assert own_models.new_card({"format": "hf", "hub": "org/m"}, {})["label"] == "org/m"
    assert own_models.new_card({"format": "onnx", "file": "x"}, {"original_name": "net.onnx"})["label"] == (
        "net.onnx"
    )
    assert own_models.new_card({"format": "onnx", "file": "x"}, {})["label"] == "onnx"


def test_new_card_cuts_long_texts() -> None:
    card = own_models.new_card({"format": "onnx", "file": "x"}, {"note": "n" * 900})
    assert len(card["note"]) == own_models.MAX_TEXT
